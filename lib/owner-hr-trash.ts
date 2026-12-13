import { createHash, randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { sessionCredentialVersion, type SessionPayload } from "./auth";
import { NO_STORE } from "./canonical-patient-http";
import { CLINIC_ZONE_FALLBACK } from "./clinicZone";
import { ensureSchema, getPool, insertAuditRow, type DbClient, type DbPool } from "./db";
import { bodyErrorResponse, readJsonBody } from "./http-body";
import { readStaffEntryMode, staffLifecycleLockKey } from "./legacy-staff-schema.mjs";
import {
  OWNER_HR_TRASH_RETENTION_DAYS,
  OWNER_HR_TRASH_SETTING_KEY,
  sqlExcludeTrashedEntity,
} from "./owner-hr-trash-sql";
import {
  evaluateOwnerEntityImpactOn,
  OwnerHrTrashError,
  type OwnerHrTrashImpactPreview,
  type OwnerHrTrashImpactSnapshot,
} from "./owner-trash-evaluators";
import {
  OWNER_RECORD_POLICY_CATALOG,
  OWNER_TRASH_MODULES,
  ownerTrashModuleLabel,
  type OwnerPolicyActionType,
  type OwnerRecordEntityKind,
  type OwnerSoftTrashableKind,
  type OwnerTrashModuleKey,
} from "./owner-trash-policy";
import { JSON_BODY_LIMIT_BYTES } from "./security-limits";
import { requireSession } from "./session";
import { loadLockedSessionAuthority } from "./staff-authority-proof-internal";
import { staffAdmissionRefusal } from "./staff-capability-editor";
import { revalidateVerifiedDurableSession, type VerifiedDurableSession } from "./staff-durable-session";
import { currentStaffEntryMode } from "./staff-entry-mode";
import { staffIdentitySchemaName } from "./staff-identity-substrate-schema.mjs";
import { selectRequestStaffEnvelope } from "./staff-session-admission";
import { withIsolation } from "./transactions";
import { readExplicitOwner } from "./verified-owner-binding";

export {
  OwnerHrTrashError,
  type OwnerHrTrashImpactPreview,
  type OwnerHrTrashImpactSnapshot,
  OWNER_RECORD_POLICY_CATALOG,
  OWNER_TRASH_MODULES,
  type OwnerPolicyActionType,
  type OwnerRecordEntityKind,
  type OwnerSoftTrashableKind,
  type OwnerTrashModuleKey,
};

export type OwnerHrTrashEntityKind = OwnerRecordEntityKind;

export interface StoredOwnerHrTrashItem {
  readonly trashId: string;
  readonly parentTrashId: string | null;
  readonly moduleKey?: OwnerTrashModuleKey;
  readonly moduleLabelAr?: string;
  readonly entityKind: OwnerHrTrashEntityKind;
  readonly entityId: number;
  readonly entityLabel: string;
  readonly preTrashStatus: string;
  readonly linkedUserId: number | null;
  readonly linkedPartyId: number | null;
  readonly trashedAt: string;
  readonly expiresAt: string;
  readonly trashedByUserId: number;
  readonly trashedByUsername: string;
  readonly reason: string;
  readonly impactSnapshot: OwnerHrTrashImpactSnapshot;
  restoredAt: string | null;
  restoredByUserId: number | null;
  restoredByUsername: string | null;
  restoreReason: string | null;
  expiredOverrideUsed: boolean;
}

interface StoredOwnerTrashOperationReceipt {
  readonly key: string;
  readonly operation: "trash" | "restore";
  readonly payloadHash: string;
  readonly trashId: string;
  readonly restoredEntityId: number | null;
  readonly response: unknown;
  readonly completedAt: string;
}

interface StoredOwnerHrTrashLedger {
  version: 1;
  items: StoredOwnerHrTrashItem[];
  operations?: StoredOwnerTrashOperationReceipt[];
}

export interface OwnerHrTrashItemView extends StoredOwnerHrTrashItem {
  readonly moduleKey: OwnerTrashModuleKey;
  readonly moduleLabelAr: string;
  readonly entityLabelAr: string;
  readonly windowStatus: "active" | "expired" | "restored";
  readonly daysRemaining: number;
}

export interface OwnerHrTrashBinView {
  readonly retentionDays: number;
  readonly autoPurge: false;
  readonly modules: typeof OWNER_TRASH_MODULES;
  readonly policyCatalog: typeof OWNER_RECORD_POLICY_CATALOG;
  readonly activeItems: readonly OwnerHrTrashItemView[];
  readonly restoredHistory: readonly OwnerHrTrashItemView[];
  readonly candidates: {
    readonly draftContracts: ReadonlyArray<{
      readonly id: number;
      readonly contractNumber: string;
      readonly title: string;
      readonly status: string;
      readonly staffId: number;
      readonly staffName: string;
    }>;
    readonly staffProfiles: ReadonlyArray<{
      readonly id: number;
      readonly fullName: string;
      readonly jobTitle: string;
      readonly department: string;
      readonly workStatus: string;
      readonly hasLinkedAccount: boolean;
    }>;
    readonly patients: ReadonlyArray<{
      readonly id: number;
      readonly patientNumber: string | null;
      readonly fullName: string;
      readonly phone: string | null;
    }>;
    readonly appointments: ReadonlyArray<{
      readonly id: number;
      readonly patientId: number;
      readonly patientName: string;
      readonly scheduledDate: string;
      readonly scheduledTime: string;
      readonly status: string;
    }>;
    readonly visits: ReadonlyArray<{
      readonly id: number;
      readonly patientId: number | null;
      readonly patientName: string;
      readonly visitDate: string;
      readonly status: string;
    }>;
    readonly labOrders: ReadonlyArray<{
      readonly id: number;
      readonly patientId: number;
      readonly patientName: string;
      readonly workType: string;
      readonly labName: string;
      readonly status: string;
    }>;
  };
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const MAX_OPERATION_RECEIPTS = 200;

// In-process serialization per schema guarantees concurrent idempotent calls serialize cleanly even on single-backend PGlite,
// complementing PostgreSQL pg_advisory_xact_lock across multi-worker DB connections.
const ownerTrashMutexBySchema = new Map<string, Promise<unknown>>();
function withOwnerTrashMutex<T>(schema: string, fn: () => Promise<T>): Promise<T> {
  const prev = ownerTrashMutexBySchema.get(schema) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  ownerTrashMutexBySchema.set(schema, next);
  return next.finally(() => {
    if (ownerTrashMutexBySchema.get(schema) === next) {
      ownerTrashMutexBySchema.delete(schema);
    }
  });
}

function posInt(raw: unknown): number | null {
  const n =
    typeof raw === "number"
      ? raw
      : typeof raw === "string" && /^[1-9]\d*$/.test(raw.trim())
        ? Number(raw.trim())
        : NaN;
  return Number.isSafeInteger(n) && n > 0 && n <= 2_147_483_647 ? n : null;
}

function parseEntityKind(raw: unknown): OwnerHrTrashEntityKind {
  if (typeof raw === "string" && Object.prototype.hasOwnProperty.call(OWNER_RECORD_POLICY_CATALOG, raw)) {
    return raw as OwnerHrTrashEntityKind;
  }
  throw new OwnerHrTrashError(
    "invalid_entity_kind",
    400,
    "نوع السجل المطلوب في سلة المحذوفات غير مدعوم.",
  );
}

function parseOptionalIdempotencyKey(raw: unknown, required: boolean): string | null {
  if (raw === undefined || raw === null || raw === "") {
    if (required) {
      throw new OwnerHrTrashError(
        "missing_idempotency_key",
        400,
        "معرّف عدم التكرار (idempotencyKey) مطلوب لهذه العملية.",
      );
    }
    return null;
  }
  if (typeof raw !== "string") {
    throw new OwnerHrTrashError("invalid_idempotency_key", 400, "معرّف عدم التكرار غير صالح.");
  }
  const key = raw.trim();
  if (key.length < 8 || key.length > 128 || !/^[A-Za-z0-9._:-]+$/.test(key)) {
    throw new OwnerHrTrashError("invalid_idempotency_key", 400, "صيغة معرّف عدم التكرار غير صالحة.");
  }
  return key;
}

function hashOperationPayload(payload: unknown): string {
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

function recordOperationReceipt(
  ledger: StoredOwnerHrTrashLedger,
  receipt: StoredOwnerTrashOperationReceipt,
): void {
  const existing = Array.isArray(ledger.operations) ? [...ledger.operations] : [];
  existing.push(receipt);
  ledger.operations = existing.slice(-MAX_OPERATION_RECEIPTS);
}

function toTrashItemView(item: StoredOwnerHrTrashItem, nowMs: number): OwnerHrTrashItemView {
  const expiresMs = Date.parse(item.expiresAt);
  const diffMs = Number.isFinite(expiresMs) ? expiresMs - nowMs : 0;
  const daysRemaining = Math.max(0, Math.ceil(diffMs / MS_PER_DAY));
  const windowStatus: OwnerHrTrashItemView["windowStatus"] =
    item.restoredAt !== null ? "restored" : diffMs >= 0 ? "active" : "expired";
  const spec = OWNER_RECORD_POLICY_CATALOG[item.entityKind] ?? OWNER_RECORD_POLICY_CATALOG.hr_staff;
  const moduleKey = item.moduleKey ?? spec.moduleKey;
  return {
    ...item,
    moduleKey,
    moduleLabelAr: item.moduleLabelAr ?? ownerTrashModuleLabel(moduleKey),
    entityLabelAr: spec.entityLabelAr,
    windowStatus,
    daysRemaining,
  };
}

async function verifyProtectedOwnerOn(
  client: DbClient,
  options: {
    readonly legacySession?: SessionPayload | null;
    readonly canonicalSession?: VerifiedDurableSession | null;
  },
  s: string,
): Promise<{ ownerUserId: number; ownerUsername: string; mode: "legacy" | "canonical" }> {
  const mode = (await readStaffEntryMode(client, s)) === "canonical" ? "canonical" : "legacy";
  if (mode === "canonical") {
    if (!options.canonicalSession) {
      throw new OwnerHrTrashError(
        "canonical_session_required",
        403,
        "سلة محذوفات المالك تتطلب جلسة الهوية الموحّدة المختومة للمالك المحمي.",
      );
    }
    const proof = await loadLockedSessionAuthority(client, options.canonicalSession, s);
    if (!proof.access.isOwner || proof.user.id !== proof.ownerUserId) {
      throw new OwnerHrTrashError(
        "forbidden_not_protected_owner",
        403,
        "سلة المحذوفات والاستعادة محصورة حصريًا بالمالك المحمي.",
      );
    }
    return {
      ownerUserId: proof.ownerUserId,
      ownerUsername: proof.user.username,
      mode: "canonical",
    };
  }

  const session = options.legacySession;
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
    throw new OwnerHrTrashError("unauthenticated", 401, "انتهت الجلسة. سجّل الدخول من جديد.");
  }

  const { rows: [user] } = await client.query<{
    id: number;
    username: string;
    role: string;
    is_active: boolean;
    password_hash: string;
  }>(
    `SELECT id, username, role, is_active, password_hash
       FROM ${s}.users
      WHERE id = $1
      LIMIT 1
      FOR SHARE`,
    [session.userId],
  );
  if (
    !user
    || !user.is_active
    || user.username.toLowerCase() !== session.username.toLowerCase()
    || sessionCredentialVersion(user.password_hash) !== session.credentialVersion
  ) {
    throw new OwnerHrTrashError("unauthenticated", 401, "انتهت الجلسة. سجّل الدخول من جديد.");
  }
  if (user.role !== "admin") {
    throw new OwnerHrTrashError(
      "forbidden_not_protected_owner",
      403,
      "سلة المحذوفات والاستعادة محصورة حصريًا بالمالك المحمي.",
    );
  }
  const explicitOwner = await readExplicitOwner(client);
  if (!explicitOwner || explicitOwner.ownerUserId !== user.id) {
    throw new OwnerHrTrashError(
      "forbidden_not_protected_owner",
      403,
      "سلة المحذوفات والاستعادة محصورة حصريًا بالمالك المحمي.",
    );
  }
  return {
    ownerUserId: Number(user.id),
    ownerUsername: user.username,
    mode: "legacy",
  };
}

async function readLedgerOn(
  client: Pick<DbClient, "query">,
  s: string,
  forUpdate: boolean,
): Promise<StoredOwnerHrTrashLedger> {
  const lockSql = forUpdate ? "FOR UPDATE" : "";
  const { rows: [row] } = await client.query<{ value: unknown }>(
    `SELECT value FROM ${s}.hr_settings WHERE key = $1 ${lockSql}`,
    [OWNER_HR_TRASH_SETTING_KEY],
  );
  if (!row || !row.value) {
    return { version: 1, items: [], operations: [] };
  }
  const parsed =
    typeof row.value === "string"
      ? (JSON.parse(row.value) as Partial<StoredOwnerHrTrashLedger>)
      : (row.value as Partial<StoredOwnerHrTrashLedger>);
  const items = Array.isArray(parsed?.items) ? [...parsed.items] : [];
  const operations = Array.isArray(parsed?.operations) ? [...parsed.operations] : [];
  return { version: 1, items, operations };
}

async function writeLedgerOn(
  client: DbClient,
  s: string,
  ledger: StoredOwnerHrTrashLedger,
  updatedBy: string,
): Promise<void> {
  await client.query(
    `INSERT INTO ${s}.hr_settings (key, value, description, updated_by, updated_at)
     VALUES ($1, $2::jsonb, $3, $4, clock_timestamp())
     ON CONFLICT (key) DO UPDATE
       SET value = EXCLUDED.value,
           description = EXCLUDED.description,
           updated_by = EXCLUDED.updated_by,
           updated_at = clock_timestamp()`,
    [
      OWNER_HR_TRASH_SETTING_KEY,
      JSON.stringify(ledger),
      "Owner 30-day multi-module soft-trash ledger without auto-purge",
      updatedBy,
    ],
  );
}

function parseMinutesSinceMidnight(timeText: string): number {
  const parts = String(timeText).slice(0, 5).split(":");
  const hh = Number(parts[0] ?? 0);
  const mm = Number(parts[1] ?? 0);
  return hh * 60 + mm;
}

function formatDateOnly(val: Date | string): string {
  if (val instanceof Date) {
    return `${val.getFullYear()}-${String(val.getMonth() + 1).padStart(2, "0")}-${String(val.getDate()).padStart(2, "0")}`;
  }
  return String(val).slice(0, 10);
}

function activeKindSet(items: readonly StoredOwnerHrTrashItem[], kind: OwnerRecordEntityKind): Set<number> {
  return new Set(
    items.filter((i) => i.restoredAt === null && i.entityKind === kind).map((i) => Number(i.entityId)),
  );
}

export async function readOwnerHrTrashBinOn(
  pool: DbPool,
  options: {
    readonly legacySession?: SessionPayload | null;
    readonly canonicalSession?: VerifiedDurableSession | null;
    readonly schema?: string;
    readonly now?: Date;
  },
): Promise<OwnerHrTrashBinView> {
  const s = staffIdentitySchemaName(options.schema ?? "public");
  const nowMs = (options.now ?? new Date()).getTime();

  return withIsolation(pool, "READ COMMITTED", async (client) => {
    await client.query("SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 0))", [
      staffLifecycleLockKey(s),
    ]);
    const owner = await verifyProtectedOwnerOn(client, options, s);
    const ledger = await readLedgerOn(client, s, false);

    const activeContractTrash = activeKindSet(ledger.items, "hr_contract");
    const activeStaffTrash = activeKindSet(ledger.items, "hr_staff");
    const activePatientTrash = activeKindSet(ledger.items, "patient");
    const activeAppointmentTrash = activeKindSet(ledger.items, "appointment");
    const activeVisitTrash = activeKindSet(ledger.items, "visit");
    const activeLabTrash = activeKindSet(ledger.items, "lab_order");

    const views = ledger.items
      .filter((i) => i.parentTrashId === null)
      .map((i) => toTrashItemView(i, nowMs));

    const activeItems = views
      .filter((i) => i.restoredAt === null)
      .sort((a, b) => Date.parse(b.trashedAt) - Date.parse(a.trashedAt));

    const restoredHistory = views
      .filter((i) => i.restoredAt !== null)
      .sort((a, b) => Date.parse(b.restoredAt!) - Date.parse(a.restoredAt!))
      .slice(0, 50);

    const { rows: draftContractRows } = await client.query<{
      id: number;
      contract_number: string;
      title: string;
      status: string;
      staff_id: number;
      staff_name: string;
    }>(
      `SELECT c.id, c.contract_number, c.title, c.status, c.staff_id, st.full_name AS staff_name
         FROM ${s}.hr_contracts c
         JOIN ${s}.hr_staff st ON st.id = c.staff_id
        WHERE c.status IN ('draft', 'under_review')
          AND c.approved_at IS NULL
          AND c.signed_at IS NULL
        ORDER BY c.id DESC
        LIMIT 100`,
    );

    const { rows: [accReg] } = await client.query<{ has_acc_links: boolean }>(
      `SELECT to_regclass($1) IS NOT NULL AS has_acc_links`,
      [`${s}.hr_staff_account_links`],
    );
    const { rows: staffRows } = await client.query<{
      id: number;
      full_name: string;
      job_title: string | null;
      department: string;
      work_status: string;
      user_id: number | null;
      open_link_user_id: number | null;
    }>(
      accReg?.has_acc_links
        ? `SELECT st.id, st.full_name, st.job_title, st.department, st.work_status, st.user_id,
                  (SELECT al.user_id FROM ${s}.hr_staff_account_links al WHERE al.staff_id = st.id AND al.closed_at IS NULL LIMIT 1) AS open_link_user_id
             FROM ${s}.hr_staff st
            ORDER BY st.id DESC
            LIMIT 100`
        : `SELECT st.id, st.full_name, st.job_title, st.department, st.work_status, st.user_id,
                  NULL::int AS open_link_user_id
             FROM ${s}.hr_staff st
            ORDER BY st.id DESC
            LIMIT 100`,
    );

    const { rows: patientRows } = await client.query<{
      id: number;
      patient_number: string | null;
      full_name: string;
      phone: string | null;
    }>(
      `SELECT id, patient_number, full_name, phone
         FROM ${s}.patients
        ORDER BY id DESC
        LIMIT 80`,
    );

    const { rows: appointmentRows } = await client.query<{
      id: number;
      patient_id: number;
      patient_name: string;
      scheduled_date: Date | string;
      scheduled_time: string;
      status: string;
    }>(
      `SELECT a.id, a.patient_id, p.full_name AS patient_name, a.scheduled_date, a.scheduled_time, a.status
         FROM ${s}.appointments a
         JOIN ${s}.patients p ON p.id = a.patient_id
        ORDER BY a.id DESC
        LIMIT 80`,
    );

    const { rows: visitRows } = await client.query<{
      id: number;
      patient_id: number | null;
      patient_name: string;
      arrived_at: Date | string;
      status: string;
    }>(
      `SELECT v.id, v.patient_id, v.patient_name, v.arrived_at, v.status
         FROM ${s}.visits v
        ORDER BY v.id DESC
        LIMIT 80`,
    );

    const { rows: labOrderRows } = await client.query<{
      id: number;
      patient_id: number;
      patient_name: string;
      work_type: string;
      lab_name: string;
      status: string;
    }>(
      `SELECT l.id, l.patient_id, p.full_name AS patient_name, l.work_type, l.lab_name, l.status
         FROM ${s}.lab_orders l
         JOIN ${s}.patients p ON p.id = l.patient_id
        ORDER BY l.id DESC
        LIMIT 80`,
    );

    return {
      retentionDays: OWNER_HR_TRASH_RETENTION_DAYS,
      autoPurge: false,
      modules: OWNER_TRASH_MODULES,
      policyCatalog: OWNER_RECORD_POLICY_CATALOG,
      activeItems,
      restoredHistory,
      candidates: {
        draftContracts: draftContractRows
          .filter(
            (c) =>
              !activeContractTrash.has(Number(c.id))
              && !activeStaffTrash.has(Number(c.staff_id)),
          )
          .map((c) => ({
            id: Number(c.id),
            contractNumber: c.contract_number,
            title: c.title,
            status: c.status,
            staffId: Number(c.staff_id),
            staffName: c.staff_name,
          })),
        staffProfiles: staffRows
          .filter((st) => {
            if (activeStaffTrash.has(Number(st.id))) return false;
            const uid =
              st.open_link_user_id !== null
                ? Number(st.open_link_user_id)
                : st.user_id !== null
                  ? Number(st.user_id)
                  : null;
            return uid !== owner.ownerUserId;
          })
          .map((st) => ({
            id: Number(st.id),
            fullName: st.full_name,
            jobTitle: st.job_title ?? "",
            department: st.department,
            workStatus: st.work_status,
            hasLinkedAccount: st.user_id !== null || st.open_link_user_id !== null,
          })),
        patients: patientRows
          .filter((p) => !activePatientTrash.has(Number(p.id)))
          .map((p) => ({
            id: Number(p.id),
            patientNumber: p.patient_number,
            fullName: p.full_name,
            phone: p.phone,
          })),
        appointments: appointmentRows
          .filter((a) => !activeAppointmentTrash.has(Number(a.id)) && !activePatientTrash.has(Number(a.patient_id)))
          .map((a) => ({
            id: Number(a.id),
            patientId: Number(a.patient_id),
            patientName: a.patient_name,
            scheduledDate: formatDateOnly(a.scheduled_date),
            scheduledTime: String(a.scheduled_time).slice(0, 5),
            status: a.status,
          })),
        visits: visitRows
          .filter(
            (v) =>
              !activeVisitTrash.has(Number(v.id))
              && (v.patient_id === null || !activePatientTrash.has(Number(v.patient_id))),
          )
          .map((v) => ({
            id: Number(v.id),
            patientId: v.patient_id === null ? null : Number(v.patient_id),
            patientName: v.patient_name,
            visitDate: formatDateOnly(v.arrived_at),
            status: v.status,
          })),
        labOrders: labOrderRows
          .filter((l) => !activeLabTrash.has(Number(l.id)) && !activePatientTrash.has(Number(l.patient_id)))
          .map((l) => ({
            id: Number(l.id),
            patientId: Number(l.patient_id),
            patientName: l.patient_name,
            workType: l.work_type,
            labName: l.lab_name,
            status: l.status,
          })),
      },
    };
  });
}

export async function previewOwnerHrTrashMoveOn(
  pool: DbPool,
  input: {
    readonly entityKind: unknown;
    readonly entityId: unknown;
  },
  options: {
    readonly legacySession?: SessionPayload | null;
    readonly canonicalSession?: VerifiedDurableSession | null;
    readonly schema?: string;
  },
): Promise<OwnerHrTrashImpactPreview> {
  const s = staffIdentitySchemaName(options.schema ?? "public");

  return withIsolation(pool, "READ COMMITTED", async (client) => {
    await client.query("SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 0))", [
      staffLifecycleLockKey(s),
    ]);
    const owner = await verifyProtectedOwnerOn(client, options, s);
    const entityKind = parseEntityKind(input.entityKind);
    const entityId = posInt(input.entityId);
    if (!entityId) {
      throw new OwnerHrTrashError("invalid_entity_id", 400, "معرّف السجل المطلوب معاينته غير صالح.");
    }
    const ledger = await readLedgerOn(client, s, false);
    return evaluateOwnerEntityImpactOn(client, s, owner.ownerUserId, ledger.items, entityKind, entityId, false);
  });
}

export async function moveHrEntityToOwnerTrashOn(
  pool: DbPool,
  input: {
    readonly entityKind: unknown;
    readonly entityId: unknown;
    readonly reason: unknown;
    readonly expectedPreviewDigest?: unknown;
    readonly idempotencyKey?: unknown;
  },
  options: {
    readonly legacySession?: SessionPayload | null;
    readonly canonicalSession?: VerifiedDurableSession | null;
    readonly schema?: string;
    readonly now?: Date;
    readonly requireIntegrityTokens?: boolean;
  },
): Promise<{
  readonly ok: true;
  readonly idempotentReplay?: boolean;
  readonly item: OwnerHrTrashItemView;
  readonly summaryAr: string;
}> {
  const s = staffIdentitySchemaName(options.schema ?? "public");
  const now = options.now ?? new Date();
  const nowIso = now.toISOString();
  const expiresIso = new Date(now.getTime() + OWNER_HR_TRASH_RETENTION_DAYS * MS_PER_DAY).toISOString();

  return withOwnerTrashMutex(s, () => withIsolation(pool, "READ COMMITTED", async (client) => {
    await client.query("SET LOCAL lock_timeout = '5s'");
    await client.query("SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 0))", [
      staffLifecycleLockKey(s),
    ]);
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('owner-hr-trash-v1', 0))");

    const owner = await verifyProtectedOwnerOn(client, options, s);
    const entityKind = parseEntityKind(input.entityKind);
    const entityId = posInt(input.entityId);
    if (!entityId) {
      throw new OwnerHrTrashError("invalid_entity_id", 400, "معرّف السجل المطلوب نقله إلى السلة غير صالح.");
    }
    const reason = typeof input.reason === "string" ? input.reason.trim() : "";
    if (reason.length < 3 || reason.length > 500) {
      throw new OwnerHrTrashError(
        "invalid_reason",
        400,
        "أدخل سببًا توثيقيًا لنقل السجل إلى سلة المحذوفات (3 إلى 500 حرف).",
      );
    }

    const idempotencyKey = parseOptionalIdempotencyKey(
      input.idempotencyKey,
      options.requireIntegrityTokens === true,
    );
    const expectedPreviewDigest =
      input.expectedPreviewDigest === undefined || input.expectedPreviewDigest === null || input.expectedPreviewDigest === ""
        ? null
        : typeof input.expectedPreviewDigest === "string"
          ? input.expectedPreviewDigest.trim()
          : null;
    if (options.requireIntegrityTokens && !expectedPreviewDigest) {
      throw new OwnerHrTrashError(
        "missing_preview_digest",
        400,
        "تأكيد بصمة معاينة الأثر (expectedPreviewDigest) مطلوب قبل النقل إلى السلة.",
      );
    }

    const ledger = await readLedgerOn(client, s, true);
    const payloadHash = hashOperationPayload({ operation: "trash", entityKind, entityId, reason });
    if (idempotencyKey) {
      const prior = ledger.operations?.find((op) => op.key === idempotencyKey);
      if (prior) {
        if (prior.operation !== "trash" || prior.payloadHash !== payloadHash) {
          throw new OwnerHrTrashError(
            "idempotency_key_conflict",
            409,
            "معرّف عدم التكرار مستخدم مسبقًا لعملية أخرى مختلفة.",
          );
        }
        return {
          ...(prior.response as { ok: true; item: OwnerHrTrashItemView; summaryAr: string }),
          idempotentReplay: true,
        };
      }
    }

    const impact = await evaluateOwnerEntityImpactOn(
      client,
      s,
      owner.ownerUserId,
      ledger.items,
      entityKind,
      entityId,
      true,
    );

    if (expectedPreviewDigest !== null && expectedPreviewDigest !== impact.previewDigest) {
      throw new OwnerHrTrashError(
        "stale_preview",
        409,
        "تغيّرت حالة السجل أو روابطه بعد المعاينة؛ أعد معاينة الأثر قبل النقل إلى السلة.",
      );
    }

    if (!impact.eligible) {
      const first = impact.blockers[0]!;
      const status = first.code === "protected_owner_immutable" ? 403 : 409;
      throw new OwnerHrTrashError(first.code, status, first.message);
    }

    if (owner.mode === "canonical" && (!options.canonicalSession || !revalidateVerifiedDurableSession(options.canonicalSession))) {
      throw new OwnerHrTrashError("unauthenticated", 401, "انتهت الجلسة أثناء التنفيذ.");
    }

    const trashId = randomUUID();
    const spec = OWNER_RECORD_POLICY_CATALOG[entityKind];
    const primaryItem: StoredOwnerHrTrashItem = {
      trashId,
      parentTrashId: null,
      moduleKey: spec.moduleKey,
      moduleLabelAr: ownerTrashModuleLabel(spec.moduleKey),
      entityKind,
      entityId,
      entityLabel: impact.entityLabel,
      preTrashStatus: impact.impactSnapshot.status,
      linkedUserId: impact.impactSnapshot.linkedUserId,
      linkedPartyId: impact.impactSnapshot.linkedPartyId,
      trashedAt: nowIso,
      expiresAt: expiresIso,
      trashedByUserId: owner.ownerUserId,
      trashedByUsername: owner.ownerUsername,
      reason,
      impactSnapshot: impact.impactSnapshot,
      restoredAt: null,
      restoredByUserId: null,
      restoredByUsername: null,
      restoreReason: null,
      expiredOverrideUsed: false,
    };

    ledger.items.push(primaryItem);

    for (const childContractId of impact.impactSnapshot.childDraftContractIds) {
      ledger.items.push({
        trashId: randomUUID(),
        parentTrashId: trashId,
        moduleKey: "hr",
        moduleLabelAr: ownerTrashModuleLabel("hr"),
        entityKind: "hr_contract",
        entityId: childContractId,
        entityLabel: `مسودة عقد تابعة #${childContractId}`,
        preTrashStatus: "draft",
        linkedUserId: impact.impactSnapshot.linkedUserId,
        linkedPartyId: impact.impactSnapshot.linkedPartyId,
        trashedAt: nowIso,
        expiresAt: expiresIso,
        trashedByUserId: owner.ownerUserId,
        trashedByUsername: owner.ownerUsername,
        reason,
        impactSnapshot: {
          staffId: impact.impactSnapshot.staffId,
          staffName: impact.impactSnapshot.staffName,
          contractNumber: null,
          status: "draft",
          linkedUserId: impact.impactSnapshot.linkedUserId,
          linkedPartyId: impact.impactSnapshot.linkedPartyId,
          childDraftContractIds: [],
        },
        restoredAt: null,
        restoredByUserId: null,
        restoredByUsername: null,
        restoreReason: null,
        expiredOverrideUsed: false,
      });
    }

    const result = {
      ok: true as const,
      item: toTrashItemView(primaryItem, now.getTime()),
      summaryAr: `نُقل السجل «${impact.entityLabel}» (#${entityId}) إلى سلة محذوفات المالك مع الاحتفاظ بمعرّفه الأصلي وروابطه ومهلة استعادة ${OWNER_HR_TRASH_RETENTION_DAYS} يومًا دون مسح تلقائي.`,
    };

    if (idempotencyKey) {
      recordOperationReceipt(ledger, {
        key: idempotencyKey,
        operation: "trash",
        payloadHash,
        trashId,
        restoredEntityId: null,
        response: result,
        completedAt: nowIso,
      });
    }

    await writeLedgerOn(client, s, ledger, owner.ownerUsername);

    await insertAuditRow(
      client,
      {
        action: "owner.trash.move",
        entity: entityKind,
        entityId: String(entityId),
        entityLabel: impact.entityLabel,
        actor: owner.ownerUsername,
        actorRole: "admin",
        details: {
          trashId,
          moduleKey: spec.moduleKey,
          entityKind,
          entityId,
          trashedAt: nowIso,
          expiresAt: expiresIso,
          retentionDays: OWNER_HR_TRASH_RETENTION_DAYS,
          autoPurge: false,
          linkedUserId: impact.impactSnapshot.linkedUserId,
          linkedPartyId: impact.impactSnapshot.linkedPartyId,
          patientId: impact.impactSnapshot.patientId ?? null,
          patientNumber: impact.impactSnapshot.patientNumber ?? null,
          referenceNumber: impact.impactSnapshot.referenceNumber ?? null,
          childDraftContractIds: impact.impactSnapshot.childDraftContractIds,
          idempotencyKey,
          reason,
        },
      },
      s,
    );

    return result;
  }));
}

async function verifyRestorePreconditionsOn(
  client: DbClient,
  s: string,
  ledger: StoredOwnerHrTrashLedger,
  target: StoredOwnerHrTrashItem,
): Promise<void> {
  const activeStaffTrash = activeKindSet(ledger.items, "hr_staff");
  const activeContractTrash = activeKindSet(ledger.items, "hr_contract");
  const activePatientTrash = activeKindSet(ledger.items, "patient");
  const activeVisitTrash = activeKindSet(ledger.items, "visit");

  if (target.entityKind === "hr_contract") {
    const { rows: [contract] } = await client.query<{
      id: number;
      staff_id: number;
      parent_contract_id: number | null;
      status: string;
      approved_at: Date | string | null;
    }>(
      `SELECT id, staff_id, parent_contract_id, status, approved_at
         FROM ${s}.hr_contracts
        WHERE id = $1
        FOR UPDATE`,
      [target.entityId],
    );
    if (!contract) {
      throw new OwnerHrTrashError("contract_not_found", 404, "تعذّر العثور على صف العقد الأصلي لاستعادته.");
    }
    if (activeStaffTrash.has(Number(contract.staff_id))) {
      throw new OwnerHrTrashError(
        "parent_staff_in_trash",
        409,
        "ملف الموظف التابع له هذا العقد موجود في سلة المحذوفات؛ استعد ملف الموظف أولًا.",
      );
    }
    if (contract.parent_contract_id !== null && activeContractTrash.has(Number(contract.parent_contract_id))) {
      throw new OwnerHrTrashError(
        "parent_contract_in_trash",
        409,
        "العقد الأساسي لهذا الملحق موجود في سلة المحذوفات؛ استعد العقد الأساسي أولًا.",
      );
    }
    if ((contract.status !== "draft" && contract.status !== "under_review") || contract.approved_at !== null) {
      throw new OwnerHrTrashError(
        "restore_conflict",
        409,
        "تغيّرت حالة العقد بعد نقله إلى السلة؛ تعذّرت الاستعادة الصامتة.",
      );
    }
    return;
  }

  if (target.entityKind === "hr_staff") {
    const { rows: [staff] } = await client.query<{ id: number; user_id: number | null }>(
      `SELECT id, user_id FROM ${s}.hr_staff WHERE id = $1 FOR UPDATE`,
      [target.entityId],
    );
    if (!staff) {
      throw new OwnerHrTrashError("staff_not_found", 404, "تعذّر العثور على صف الموظف الأصلي لاستعادته.");
    }
    const uid = target.impactSnapshot.linkedUserId ?? (staff.user_id === null ? null : Number(staff.user_id));
    if (uid !== null) {
      const { rows: collisions } = await client.query<{ id: number }>(
        `SELECT id FROM ${s}.hr_staff WHERE user_id = $1 AND id <> $2 AND ${sqlExcludeTrashedEntity("hr_staff", "hr_staff.id", s)}`,
        [uid, target.entityId],
      );
      if (collisions.length > 0) {
        throw new OwnerHrTrashError(
          "restore_conflict",
          409,
          "تعارض استعادة: حساب المستخدم المرتبط سابقًا بهذا الملف قد رُبط بملف موظف آخر.",
        );
      }
    }
    return;
  }

  if (target.entityKind === "patient") {
    const { rows: [patient] } = await client.query<{ id: number; patient_number: string | null }>(
      `SELECT id, patient_number FROM ${s}.patients WHERE id = $1 FOR UPDATE`,
      [target.entityId],
    );
    if (!patient) {
      throw new OwnerHrTrashError("patient_not_found", 404, "تعذّر العثور على ملف المريض الأصلي لاستعادته.");
    }
    if (patient.patient_number) {
      const { rows: numCollisions } = await client.query<{ id: number }>(
        `SELECT id FROM ${s}.patients WHERE patient_number = $1 AND id <> $2 AND ${sqlExcludeTrashedEntity("patient", "patients.id", s)}`,
        [patient.patient_number, target.entityId],
      );
      if (numCollisions.length > 0) {
        throw new OwnerHrTrashError(
          "restore_conflict",
          409,
          "تعارض استعادة: رقم ملف المريض مستخدم في سجل نشط آخر.",
        );
      }
    }
    return;
  }

  if (target.entityKind === "appointment") {
    const { rows: [appt] } = await client.query<{
      id: number;
      patient_id: number;
      doctor_id: number | null;
      scheduled_date: Date | string;
      scheduled_time: string;
      duration_minutes: number;
      chair_no: number | null;
      occupies_chair: boolean | null;
      status: string;
    }>(
      `SELECT id, patient_id, doctor_id, scheduled_date, scheduled_time, duration_minutes, chair_no, occupies_chair, status
         FROM ${s}.appointments
        WHERE id = $1
        FOR UPDATE`,
      [target.entityId],
    );
    if (!appt) {
      throw new OwnerHrTrashError("appointment_not_found", 404, "تعذّر العثور على الموعد الأصلي لاستعادته.");
    }
    if (activePatientTrash.has(Number(appt.patient_id))) {
      throw new OwnerHrTrashError(
        "parent_patient_in_trash",
        409,
        "ملف المريض التابع له هذا الموعد موجود في سلة المحذوفات؛ استعد ملف المريض أولًا.",
      );
    }
    if (appt.status !== "cancelled" && appt.status !== "no_show") {
      const dateStr = formatDateOnly(appt.scheduled_date);
      const startA = parseMinutesSinceMidnight(appt.scheduled_time);
      const endA = startA + Number(appt.duration_minutes || 30);
      const { rows: dayAppts } = await client.query<{
        id: number;
        patient_id: number;
        doctor_id: number | null;
        scheduled_time: string;
        duration_minutes: number;
        chair_no: number | null;
        occupies_chair: boolean | null;
      }>(
        `SELECT id, patient_id, doctor_id, scheduled_time, duration_minutes, chair_no, occupies_chair
           FROM ${s}.appointments a2
          WHERE a2.scheduled_date = $1::date
            AND a2.id <> $2
            AND a2.status NOT IN ('cancelled', 'no_show')
            AND ${sqlExcludeTrashedEntity("appointment", "a2.id", s)}
          FOR SHARE`,
        [dateStr, target.entityId],
      );
      for (const other of dayAppts) {
        const startB = parseMinutesSinceMidnight(other.scheduled_time);
        const endB = startB + Number(other.duration_minutes || 30);
        if (!(startA < endB && startB < endA)) continue;

        const sameChair =
          appt.chair_no !== null
          && other.chair_no !== null
          && appt.chair_no === other.chair_no
          && appt.occupies_chair !== false
          && other.occupies_chair !== false;
        const sameDoctor =
          appt.doctor_id !== null
          && other.doctor_id !== null
          && Number(appt.doctor_id) === Number(other.doctor_id);
        const samePatient = Number(appt.patient_id) === Number(other.patient_id);

        if (sameChair || sameDoctor || samePatient) {
          throw new OwnerHrTrashError(
            "restore_conflict",
            409,
            "تعارض استعادة: شُغل هذا الموعد (الطبيب أو الكرسي أو نفس المريض) بموعد آخر نشط أثناء بقائه في السلة.",
          );
        }
      }
    }
    return;
  }

  if (target.entityKind === "visit") {
    const { rows: [visit] } = await client.query<{
      id: number;
      patient_id: number | null;
      visit_day: Date | string;
      status: string;
    }>(
      `SELECT id, patient_id, (arrived_at AT TIME ZONE $2)::date AS visit_day, status
         FROM ${s}.visits WHERE id = $1 FOR UPDATE`,
      [target.entityId, CLINIC_ZONE_FALLBACK],
    );
    if (!visit) {
      throw new OwnerHrTrashError("visit_not_found", 404, "تعذّر العثور على صف الزيارة الأصلية لاستعادتها.");
    }
    if (visit.patient_id !== null) {
      if (activePatientTrash.has(Number(visit.patient_id))) {
        throw new OwnerHrTrashError(
          "parent_patient_in_trash",
          409,
          "ملف المريض التابع لهذه الزيارة موجود في سلة المحذوفات؛ استعد ملف المريض أولًا.",
        );
      }
      if (visit.status === "waiting" || visit.status === "called" || visit.status === "in_chair") {
        const dateStr = formatDateOnly(visit.visit_day);
        const { rows: activeVisits } = await client.query<{ id: number }>(
          `SELECT id
             FROM ${s}.visits v2
            WHERE v2.patient_id = $1
              AND (v2.arrived_at AT TIME ZONE $4)::date = $2::date
              AND v2.id <> $3
              AND v2.status IN ('waiting', 'called', 'in_chair')
              AND ${sqlExcludeTrashedEntity("visit", "v2.id", s)}`,
          [visit.patient_id, dateStr, target.entityId, CLINIC_ZONE_FALLBACK],
        );
        if (activeVisits.length > 0) {
          throw new OwnerHrTrashError(
            "restore_conflict",
            409,
            "تعارض استعادة: للمريض زيارة نشطة أخرى في نفس اليوم؛ أنهِها أولًا قبل استعادة هذه الزيارة.",
          );
        }
      }
    }
    return;
  }

  if (target.entityKind === "lab_order") {
    const { rows: [order] } = await client.query<{
      id: number;
      patient_id: number;
      visit_id: number | null;
    }>(
      `SELECT id, patient_id, visit_id FROM ${s}.lab_orders WHERE id = $1 FOR UPDATE`,
      [target.entityId],
    );
    if (!order) {
      throw new OwnerHrTrashError("lab_order_not_found", 404, "تعذّر العثور على طلب المختبر الأصلي لاستعادته.");
    }
    if (activePatientTrash.has(Number(order.patient_id))) {
      throw new OwnerHrTrashError(
        "parent_patient_in_trash",
        409,
        "ملف المريض التابع لطلب المختبر موجود في سلة المحذوفات؛ استعد ملف المريض أولًا.",
      );
    }
    if (order.visit_id !== null && activeVisitTrash.has(Number(order.visit_id))) {
      throw new OwnerHrTrashError(
        "parent_visit_in_trash",
        409,
        "الزيارة المرتبطة بطلب المختبر موجودة في سلة المحذوفات؛ استعد الزيارة أولًا.",
      );
    }
    return;
  }

  throw new OwnerHrTrashError(
    "restore_unsupported_kind",
    409,
    "هذا النوع من السجلات غير قابل للاستعادة من سلة المحذوفات.",
  );
}

export async function restoreHrEntityFromOwnerTrashOn(
  pool: DbPool,
  input: {
    readonly trashId: unknown;
    readonly reason: unknown;
    readonly allowExpiredOverride?: unknown;
    readonly idempotencyKey?: unknown;
  },
  options: {
    readonly legacySession?: SessionPayload | null;
    readonly canonicalSession?: VerifiedDurableSession | null;
    readonly schema?: string;
    readonly now?: Date;
    readonly requireIntegrityTokens?: boolean;
  },
): Promise<{
  readonly ok: true;
  readonly idempotentReplay?: boolean;
  readonly item: OwnerHrTrashItemView;
  readonly restoredEntityKind: OwnerHrTrashEntityKind;
  readonly restoredEntityId: number;
  readonly summaryAr: string;
}> {
  const s = staffIdentitySchemaName(options.schema ?? "public");
  const allowExpiredOverride = input.allowExpiredOverride === true;
  const now = options.now ?? new Date();
  const nowMs = now.getTime();
  const nowIso = now.toISOString();

  return withOwnerTrashMutex(s, () => withIsolation(pool, "READ COMMITTED", async (client) => {
    await client.query("SET LOCAL lock_timeout = '5s'");
    await client.query("SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 0))", [
      staffLifecycleLockKey(s),
    ]);
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('owner-hr-trash-v1', 0))");

    const owner = await verifyProtectedOwnerOn(client, options, s);
    const trashId = typeof input.trashId === "string" ? input.trashId.trim() : "";
    if (!trashId || trashId.length > 100) {
      throw new OwnerHrTrashError("invalid_trash_id", 400, "معرّف عنصر سلة المحذوفات غير صالح.");
    }
    const reason = typeof input.reason === "string" ? input.reason.trim() : "";
    if (reason.length < 3 || reason.length > 500) {
      throw new OwnerHrTrashError(
        "invalid_reason",
        400,
        "أدخل سببًا توثيقيًا لاستعادة السجل من سلة المحذوفات (3 إلى 500 حرف).",
      );
    }
    const idempotencyKey = parseOptionalIdempotencyKey(
      input.idempotencyKey,
      options.requireIntegrityTokens === true,
    );

    const ledger = await readLedgerOn(client, s, true);
    const payloadHash = hashOperationPayload({
      operation: "restore",
      trashId,
      reason,
      allowExpiredOverride,
    });
    if (idempotencyKey) {
      const prior = ledger.operations?.find((op) => op.key === idempotencyKey);
      if (prior) {
        if (prior.operation !== "restore" || prior.payloadHash !== payloadHash) {
          throw new OwnerHrTrashError(
            "idempotency_key_conflict",
            409,
            "معرّف عدم التكرار مستخدم مسبقًا لعملية استعادة مختلفة.",
          );
        }
        return {
          ...(prior.response as {
            ok: true;
            item: OwnerHrTrashItemView;
            restoredEntityKind: OwnerHrTrashEntityKind;
            restoredEntityId: number;
            summaryAr: string;
          }),
          idempotentReplay: true,
        };
      }
    }

    const target = ledger.items.find((i) => i.trashId === trashId && i.parentTrashId === null);
    if (!target) {
      throw new OwnerHrTrashError("trash_item_not_found", 404, "العنصر المطلوب غير موجود في سلة المحذوفات.");
    }
    if (target.restoredAt !== null) {
      throw new OwnerHrTrashError("trash_item_already_restored", 409, "تمت استعادة هذا العنصر مسبقًا.");
    }

    const isExpired = nowMs > Date.parse(target.expiresAt);
    if (isExpired && !allowExpiredOverride) {
      throw new OwnerHrTrashError(
        "trash_window_expired",
        409,
        `انتهت مهلة الاستعادة العادية (${OWNER_HR_TRASH_RETENTION_DAYS} يومًا)؛ السجل محفوظ بلا مسح تلقائي ويتطلب تأكيد استعادة استثنائية من المالك.`,
      );
    }

    await verifyRestorePreconditionsOn(client, s, ledger, target);

    if (owner.mode === "canonical" && (!options.canonicalSession || !revalidateVerifiedDurableSession(options.canonicalSession))) {
      throw new OwnerHrTrashError("unauthenticated", 401, "انتهت الجلسة أثناء التنفيذ.");
    }

    target.restoredAt = nowIso;
    target.restoredByUserId = owner.ownerUserId;
    target.restoredByUsername = owner.ownerUsername;
    target.restoreReason = reason;
    target.expiredOverrideUsed = isExpired;

    for (const child of ledger.items) {
      if (child.parentTrashId === target.trashId && child.restoredAt === null) {
        child.restoredAt = nowIso;
        child.restoredByUserId = owner.ownerUserId;
        child.restoredByUsername = owner.ownerUsername;
        child.restoreReason = reason;
        child.expiredOverrideUsed = isExpired;
      }
    }

    const result = {
      ok: true as const,
      item: toTrashItemView(target, nowMs),
      restoredEntityKind: target.entityKind,
      restoredEntityId: target.entityId,
      summaryAr: `تمت استعادة السجل «${target.entityLabel}» بمعرّفه الأصلي (#${target.entityId}) وكافة روابطه بنجاح.`,
    };

    if (idempotencyKey) {
      recordOperationReceipt(ledger, {
        key: idempotencyKey,
        operation: "restore",
        payloadHash,
        trashId: target.trashId,
        restoredEntityId: target.entityId,
        response: result,
        completedAt: nowIso,
      });
    }

    await writeLedgerOn(client, s, ledger, owner.ownerUsername);

    const spec = OWNER_RECORD_POLICY_CATALOG[target.entityKind];
    await insertAuditRow(
      client,
      {
        action: "owner.trash.restore",
        entity: target.entityKind,
        entityId: String(target.entityId),
        entityLabel: target.entityLabel,
        actor: owner.ownerUsername,
        actorRole: "admin",
        details: {
          trashId: target.trashId,
          moduleKey: target.moduleKey ?? spec?.moduleKey ?? "hr",
          entityKind: target.entityKind,
          entityId: target.entityId,
          preservedOriginalId: target.entityId,
          linkedUserId: target.linkedUserId,
          linkedPartyId: target.linkedPartyId,
          patientId: target.impactSnapshot.patientId ?? null,
          patientNumber: target.impactSnapshot.patientNumber ?? null,
          referenceNumber: target.impactSnapshot.referenceNumber ?? null,
          expiredOverrideUsed: isExpired,
          idempotencyKey,
          reason,
        },
      },
      s,
    );

    return result;
  }));
}

// ─── HTTP Route Handlers ──────────────────────────────────────────────────────

function jsonResponse(data: unknown, status = 200): NextResponse {
  return NextResponse.json(data, { status, headers: NO_STORE });
}

export async function handleOwnerHrTrashGet(): Promise<NextResponse> {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return jsonResponse({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, 401);
  }
  await ensureSchema();

  if (selected.kind === "canonical") {
    try {
      const bin = await readOwnerHrTrashBinOn(getPool(), { canonicalSession: selected.handle });
      return jsonResponse(bin);
    } catch (error) {
      if (error instanceof OwnerHrTrashError) {
        return jsonResponse({ code: error.code, message: error.message }, error.status);
      }
      const refusal = staffAdmissionRefusal(error);
      if (refusal) return jsonResponse({ code: refusal.code, message: refusal.message }, refusal.status);
      return jsonResponse({ message: "تعذّر تحميل سلة محذوفات المالك." }, 500);
    }
  }

  if ((await currentStaffEntryMode()) === "canonical") {
    return jsonResponse(
      {
        code: "canonical_session_required",
        message: "سلة محذوفات المالك تتطلب جلسة الهوية الموحّدة المختومة.",
      },
      403,
    );
  }

  const session = await requireSession();
  if (!session) {
    return jsonResponse({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, 401);
  }

  try {
    const bin = await readOwnerHrTrashBinOn(getPool(), { legacySession: session });
    return jsonResponse(bin);
  } catch (error) {
    if (error instanceof OwnerHrTrashError) {
      return jsonResponse({ code: error.code, message: error.message }, error.status);
    }
    return jsonResponse({ message: "تعذّر تحميل سلة محذوفات المالك." }, 500);
  }
}

export async function handleOwnerHrTrashPost(
  request: Request,
  routeOpts?: { readonly requireIntegrityTokens?: boolean },
): Promise<NextResponse> {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return jsonResponse({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, 401);
  }

  await ensureSchema();

  // Enforce Protected Owner authorization BEFORE parsing or validating the request body (TD-04)
  let legacySession: SessionPayload | null = null;
  if (selected.kind === "canonical") {
    try {
      await withIsolation(getPool(), "READ COMMITTED", async (client) => {
        await client.query("SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 0))", [
          staffLifecycleLockKey("public"),
        ]);
        await verifyProtectedOwnerOn(client, { canonicalSession: selected.handle }, "public");
      });
    } catch (error) {
      if (error instanceof OwnerHrTrashError) {
        return jsonResponse({ code: error.code, message: error.message }, error.status);
      }
      const refusal = staffAdmissionRefusal(error);
      if (refusal) return jsonResponse({ code: refusal.code, message: refusal.message }, refusal.status);
      return jsonResponse({ message: "تعذّر التحقق من صلاحية المالك المحمي." }, 500);
    }
  } else {
    if ((await currentStaffEntryMode()) === "canonical") {
      return jsonResponse(
        {
          code: "canonical_session_required",
          message: "سلة محذوفات المالك تتطلب جلسة الهوية الموحّدة المختومة.",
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
          message: "سلة المحذوفات والاستعادة محصورة حصريًا بالمالك المحمي.",
        },
        403,
      );
    }
    try {
      await withIsolation(getPool(), "READ COMMITTED", async (client) => {
        await client.query("SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 0))", [
          staffLifecycleLockKey("public"),
        ]);
        await verifyProtectedOwnerOn(client, { legacySession }, "public");
      });
    } catch (error) {
      if (error instanceof OwnerHrTrashError) {
        return jsonResponse({ code: error.code, message: error.message }, error.status);
      }
      return jsonResponse({ message: "تعذّر التحقق من صلاحية المالك المحمي." }, 500);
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

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return jsonResponse({ code: "invalid_body", message: "بيانات الطلب غير صالحة." }, 400);
  }
  const source = body as Record<string, unknown>;
  const operation = source.operation;
  const requireIntegrityTokens = routeOpts?.requireIntegrityTokens === true;

  const runOperation = async (opts: {
    legacySession?: SessionPayload | null;
    canonicalSession?: VerifiedDurableSession | null;
  }) => {
    if (operation === "preview") {
      return previewOwnerHrTrashMoveOn(
        getPool(),
        { entityKind: source.entityKind, entityId: source.entityId },
        opts,
      );
    }
    if (operation === "trash") {
      return moveHrEntityToOwnerTrashOn(
        getPool(),
        {
          entityKind: source.entityKind,
          entityId: source.entityId,
          reason: source.reason,
          expectedPreviewDigest: source.expectedPreviewDigest,
          idempotencyKey: source.idempotencyKey,
        },
        { ...opts, requireIntegrityTokens },
      );
    }
    if (operation === "restore") {
      return restoreHrEntityFromOwnerTrashOn(
        getPool(),
        {
          trashId: source.trashId,
          reason: source.reason,
          allowExpiredOverride: source.allowExpiredOverride,
          idempotencyKey: source.idempotencyKey,
        },
        { ...opts, requireIntegrityTokens },
      );
    }
    throw new OwnerHrTrashError(
      "invalid_operation",
      400,
      "العملية المطلوبة يجب أن تكون preview أو trash أو restore.",
    );
  };

  if (selected.kind === "canonical") {
    try {
      const result = await runOperation({ canonicalSession: selected.handle });
      return jsonResponse(result);
    } catch (error) {
      if (error instanceof OwnerHrTrashError) {
        return jsonResponse({ code: error.code, message: error.message }, error.status);
      }
      const refusal = staffAdmissionRefusal(error);
      if (refusal) return jsonResponse({ code: refusal.code, message: refusal.message }, refusal.status);
      return jsonResponse({ message: "تعذّر تنفيذ عملية سلة المحذوفات." }, 500);
    }
  }

  try {
    const result = await runOperation({ legacySession });
    return jsonResponse(result);
  } catch (error) {
    if (error instanceof OwnerHrTrashError) {
      return jsonResponse({ code: error.code, message: error.message }, error.status);
    }
    return jsonResponse({ message: "تعذّر تنفيذ عملية سلة المحذوفات." }, 500);
  }
}
