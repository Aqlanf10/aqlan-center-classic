import "server-only";
import { CLINIC_TIME_ZONE, getLabOrderWith, getSettingsWith, labCountsWith, listLabNamesWith, listLabOrdersWith, listLabServicesWith, patientInDoctorScopeWith } from "./db";
import { toLabDispatchExternal, type LabOrder, type LabOrderClinicalDTO } from "./lab";
import { getLabOrderCustodyDetailOn, type LabOrderCustodyDetail } from "./lab-operations-custody";
import type { LabBacklogFilter } from "./lab-backlog";
import { readLabBacklogWith } from "./lab-backlog-db";
import { runCanonicalReadSnapshot } from "./canonical-read-snapshot";
import type { VerifiedDurableSession } from "./staff-durable-session";

/**
 * Canonical lab reads (M2 slice 66): GET /api/lab and GET /api/lab/backlog.
 *
 * - Orders (`read:lab.orders`, clinical.lab.view): one owning REPEATABLE READ snapshot.
 *   The patient scope is applied in SQL before the list limit (`own` = the central
 *   DOCTOR_PATIENT_CONDITION; a patient outside it answers like a patient without
 *   orders). The legacy route listed every clinic order to every admitted role.
 * - Money: the clinical fields are an ALLOWLIST; cost, base amount, rate, payable,
 *   accounts and posting are added only with `finance.cost-prices.view`. The legacy
 *   route hid only cost/currency from doctors (the base amount and rate stayed visible).
 * - Badge counts (`summary=1`) follow the same scope.
 * - Backlog (`read:lab.backlog`): the whole clinic's open work, so the WHOLE patient
 *   scope is required (`all`; `own` is refused). Linked tasks (titles, assignees) only
 *   with `tasks.use`; private tasks of others never (unchanged SQL).
 */
export class CanonicalLabReadRefusal extends Error {
  constructor(readonly code: "invalid_lab_query", readonly status: 400, message: string) {
    super(message);
    this.name = "CanonicalLabReadRefusal";
  }
}

const CLINICAL_KEYS = Object.freeze([
  "id", "patientId", "patientName", "patientNumber", "patientPhone", "labName", "labPhone", "partyId", "labServiceId", "serviceName",
  "workType", "details", "toothNumbers", "shade", "shadeSpecification", "shadeSpecificationWarning", "stumpShade", "priority", "impressionType",
  "sentDate", "dueDate", "status", "receivedAt", "deliveredAt", "doctorId", "doctorName", "visitId", "toothCode", "source",
  "qualityCheck", "qualityNotes", "remakeOriginalId", "remakeReason", "technicianName", "note", "createdAt",
  "requiresTryIn", "pieceLocation", "storageDrawer", "storageSlot", "currentCycleNo",
  "tryInReadyAt", "finalReadyAt", "canBookTryIn", "canBookFinal", "doctorClosedAt", "custodyNurseUserId", "coordinatorUserId",
  "closingDoctorUserId", "nextActionCode", "nextActionDueAt", "nextActionOwnerUserId", "openExceptionCount",
] as const satisfies readonly (keyof LabOrderClinicalDTO)[]);

/** The clinical projection of an order: only allowlisted fields, never the money group. */
export function clinicalLabOrder(order: LabOrder): LabOrderClinicalDTO {
  const out: Record<string, unknown> = {};
  for (const key of CLINICAL_KEYS) if (key in order) out[key] = (order as unknown as Record<string, unknown>)[key];
  return out as unknown as LabOrderClinicalDTO;
}

export async function readCanonicalLabOrders(session: VerifiedDurableSession, params: URLSearchParams) {
  const summaryOnly = params.get("summary") === "1";
  const withServices = params.get("services") === "1";
  const rawPatient = params.get("patientId");
  let patientId: number | null = null;
  if (rawPatient !== null && rawPatient !== "") {
    // Digits only: `Number("1e9")` is an integer too.
    if (!/^[1-9][0-9]{0,9}$/.test(rawPatient) || Number(rawPatient) > 2147483647) throw new CanonicalLabReadRefusal("invalid_lab_query", 400, "رقم المريض غير صالح.");
    patientId = Number(rawPatient);
  }
  return runCanonicalReadSnapshot(session, "read:lab.orders", async (query, scope) => {
    const clinician = scope.patientScope.kind === "own" ? scope.patientScope.clinicianPartyId : null;
    const costs = scope.granted("finance.cost-prices.view");
    if (summaryOnly) return labCountsWith(query, undefined, clinician);
    // One snapshot, read in order (a client runs one statement at a time).
    const orders = await listLabOrdersWith(query, patientId !== null ? { patientId } : undefined, clinician);
    const labs = await listLabNamesWith(query, clinician);
    const labServices = withServices ? await listLabServicesWith(query, false, clinician) : null;
    // The forms' directory (M2 slices 68–69): active labs and doctors, names only — never
    // money — and only for those who may create or correct orders.
    const directory = scope.granted("clinical.lab.order") || scope.granted("clinical.visits.document") ? {
      labParties: (await query.query<{ id: number; name: string; phone: string | null }>(
        "SELECT id, name, phone FROM parties WHERE kind = 'lab' AND is_active ORDER BY name, id LIMIT 200")).rows,
      doctors: (await query.query<{ id: number; name: string }>(
        "SELECT id, name FROM parties WHERE kind = 'doctor' AND is_active ORDER BY name, id LIMIT 200")).rows,
    } : {};
    return {
      orders: costs ? orders : orders.map(clinicalLabOrder),
      labs,
      ...(labServices ? { labServices } : {}),
      ...directory,
      projection: { costs },
    };
  }, { errorPrefix: "STAFF_READ", maxBytes: 4 * 1024 * 1024 });
}

export async function readCanonicalLabBacklog(session: VerifiedDurableSession, input: { filter: LabBacklogFilter; page: number }) {
  return runCanonicalReadSnapshot(session, "read:lab.backlog", async (query, scope) => {
    // The whole clinic's open work: a clinician's own scope is not enough.
    if (scope.patientScope.kind !== "all") throw new Error("STAFF_READ_RECORD_SCOPE_DENIED");
    return readLabBacklogWith(query, input, CLINIC_TIME_ZONE, { userId: scope.userId, tasks: scope.granted("tasks.use") });
  }, { errorPrefix: "STAFF_READ", maxBytes: 1024 * 1024 });
}

export async function readCanonicalLabPrintContext(
  session: VerifiedDurableSession,
  orderId: number,
  options: { readonly includeCustody?: boolean; readonly requireClinicalSheet?: boolean } = {},
) {
  return runCanonicalReadSnapshot(session, "read:lab.orders", async (query, scope) => {
    if (scope.patientScope.kind === "none") throw new Error("STAFF_READ_RECORD_SCOPE_DENIED");
    if (options.requireClinicalSheet && !scope.granted("clinical.visits.document")) {
      throw new Error("STAFF_READ_RECORD_SCOPE_DENIED");
    }
    const order = await getLabOrderWith(query, orderId);
    if (!order) return null;
    if (scope.patientScope.kind === "own" && scope.patientScope.clinicianPartyId !== null) {
      const ok = await patientInDoctorScopeWith(query, scope.patientScope.clinicianPartyId, order.patientId);
      if (!ok) return null;
    }
    const settings = await getSettingsWith(query);
    const custody: LabOrderCustodyDetail | null = options.includeCustody
      ? await getLabOrderCustodyDetailOn(query, orderId)
      : null;
    return { order: toLabDispatchExternal(order, settings), settings, custody };
  }, { errorPrefix: "STAFF_READ", maxBytes: 1024 * 1024 });
}
