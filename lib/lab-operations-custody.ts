import { labCurrentReceiptSql } from "./lab-current-receipt-sql";
import "server-only";
import { insertAppointmentOnClient, type DbClient } from "./db";
import { describeAudit, sanitizeDetails } from "./audit";
import { clinicTodayYmd } from "./clinicZone";
import { LabFinancialBoundaryError, savedLabPayableSnapshot } from "./lab-financial-boundary";
import {
  LAB_CUSTODY_STAGES,
  LAB_EXCEPTION_LABEL,
  LAB_NEXT_ACTION_LABEL,
  LAB_PIECE_LOCATION_LABEL,
  type LabAgreementCadence,
  type LabAgreementRecord,
  type LabAgreementRemakePolicy,
  type LabAppointmentPurpose,
  type LabContactChannel,
  type LabContactOutcome,
  type LabContactTargetKind,
  type LabCustodyStageCode,
  type LabExceptionCode,
  type LabHandoffProofKind,
  type LabOperationsDashboardSnapshot,
  type LabOperationsQueueRow,
  type LabOrderCustodyDetail,
  type LabPieceLocation,
  type LabResponsibilityRole,
} from "./lab-operations-custody-types";

export * from "./lab-operations-custody-types";

export class LabOperationsCustodyError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "LabOperationsCustodyError";
  }
}

export interface LabCustodyActor {
  readonly userId: number;
  readonly username: string;
  readonly displayName?: string | null;
  readonly role: string;
  readonly isOwner?: boolean;
  readonly mayCloseClinical?: boolean;
  readonly mayBookAppointment?: boolean;
  readonly mayResolveOwnerExceptions?: boolean;
  readonly canAccessPatient?: (patientId: number) => Promise<boolean>;
}

function dateYmd(value: Date | string | null | undefined): string {
  if (!value) return "";
  if (value instanceof Date) {
    return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, "0")}-${String(value.getDate()).padStart(2, "0")}`;
  }
  return String(value).slice(0, 10);
}

function stageLabel(code: LabCustodyStageCode): string {
  return LAB_CUSTODY_STAGES.find((s) => s.code === code)?.labelAr ?? code;
}

function cleanText(value: unknown, max = 300): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

function positiveInt(value: unknown): number | null {
  const n = typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value.trim()) : NaN;
  return Number.isSafeInteger(n) && n > 0 && n <= 2147483647 ? n : null;
}

async function insertAuditTx(
  client: DbClient,
  action: Parameters<typeof describeAudit>[0],
  entity: string,
  entityId: string | number,
  entityLabel: string,
  details: Record<string, unknown> | null,
  actor: LabCustodyActor,
): Promise<void> {
  await client.query(
    `INSERT INTO audit_log (action, entity, entity_id, summary, details, actor, actor_role)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)`,
    [
      action,
      entity,
      String(entityId),
      describeAudit(action, entityLabel),
      JSON.stringify(sanitizeDetails(details)),
      actor.username,
      actor.role,
    ],
  );
}

async function insertLabTrackingTx(
  client: DbClient,
  orderId: number,
  action: string,
  fromStatus: string | null,
  toStatus: string | null,
  notes: string | null,
  actor: LabCustodyActor,
): Promise<void> {
  await client.query(
    `INSERT INTO lab_order_tracking (lab_order_id, action, from_status, to_status, notes, actor, actor_role)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [orderId, action, fromStatus, toStatus, notes, actor.username, actor.role],
  );
}

async function resolveActiveUser(client: Pick<DbClient, "query">, userId: number): Promise<{ id: number; name: string }> {
  const { rows } = await client.query<{ id: number; name: string }>(
    `SELECT id, COALESCE(NULLIF(TRIM(display_name), ''), username) AS name
       FROM users
      WHERE id = $1 AND is_active = TRUE`,
    [userId],
  );
  if (!rows[0]) {
    throw new LabOperationsCustodyError("invalid_responsible_user", 400, "المسؤول المحدّد غير موجود أو حسابه غير نشط.");
  }
  return rows[0];
}

async function resolveSubstituteFor(
  client: Pick<DbClient, "query">,
  orderId: number,
  roleKind: LabResponsibilityRole,
  primaryUserId: number | null,
): Promise<{ effectiveUserId: number | null; effectiveName: string | null; reason: string | null }> {
  if (!primaryUserId) return { effectiveUserId: null, effectiveName: null, reason: null };
  const { rows } = await client.query<{
    substitute_user_id: number;
    substitute_name: string;
    reason: string;
  }>(
    `SELECT h.substitute_user_id,
            COALESCE(NULLIF(TRIM(u.display_name), ''), u.username) AS substitute_name,
            h.reason
       FROM lab_responsibility_handovers h
       JOIN users u ON u.id = h.substitute_user_id AND u.is_active = TRUE
      WHERE h.role_kind = $1
        AND h.primary_user_id = $2
        AND (h.lab_order_id IS NULL OR h.lab_order_id = $3)
        AND h.closed_at IS NULL
        AND h.effective_from <= NOW()
        AND (h.effective_to IS NULL OR h.effective_to > NOW())
      ORDER BY (h.lab_order_id IS NOT NULL) DESC, h.id DESC
      LIMIT 1`,
    [roleKind, primaryUserId, orderId],
  );
  if (rows[0]) {
    return { effectiveUserId: rows[0].substitute_user_id, effectiveName: rows[0].substitute_name, reason: rows[0].reason };
  }
  const { rows: [primary] } = await client.query<{ name: string }>(
    `SELECT COALESCE(NULLIF(TRIM(display_name), ''), username) AS name FROM users WHERE id = $1`,
    [primaryUserId],
  );
  return { effectiveUserId: primaryUserId, effectiveName: primary?.name ?? null, reason: null };
}

async function openOrTouchExceptionTx(
  client: DbClient,
  input: {
    orderId: number;
    code: LabExceptionCode;
    severity: "info" | "warning" | "critical";
    escalatedToOwner?: boolean;
    assignedUserId?: number | null;
    summary: string;
    details?: Record<string, unknown>;
  },
): Promise<void> {
  const { rows } = await client.query<{ id: number }>(
    `SELECT id FROM lab_exceptions WHERE lab_order_id = $1 AND exception_code = $2 AND status IN ('open','acknowledged') LIMIT 1`,
    [input.orderId, input.code],
  );
  if (rows[0]) {
    await client.query(
      `UPDATE lab_exceptions
          SET severity = CASE WHEN $2 = 'critical' OR severity = 'critical' THEN 'critical' ELSE $2 END,
              escalated_to_owner = escalated_to_owner OR $3,
              assigned_user_id = COALESCE($4, assigned_user_id),
              summary = $5,
              details = $6::jsonb
        WHERE id = $1`,
      [rows[0].id, input.severity, input.escalatedToOwner === true, input.assignedUserId ?? null, input.summary, JSON.stringify(input.details ?? {})],
    );
    return;
  }
  await client.query(
    `INSERT INTO lab_exceptions (lab_order_id, exception_code, severity, escalated_to_owner, assigned_user_id, summary, details)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
    [input.orderId, input.code, input.severity, input.escalatedToOwner === true, input.assignedUserId ?? null, input.summary, JSON.stringify(input.details ?? {})],
  );
}

async function resolveExceptionsTx(
  client: DbClient,
  orderId: number,
  codes: readonly LabExceptionCode[],
  actor: LabCustodyActor,
  note: string,
): Promise<void> {
  if (!codes.length) return;
  await client.query(
    `UPDATE lab_exceptions
        SET status = 'resolved',
            resolved_at = NOW(),
            resolved_by_user_id = $3,
            resolution_note = $4
      WHERE lab_order_id = $1
        AND exception_code = ANY($2::text[])
        AND status IN ('open','acknowledged')`,
    [orderId, [...codes], actor.userId, note],
  );
}

/** Reads full custody state, 8-handoff + doctor-close trail, linked appointments,
 * contact attempts, and open exceptions for a single order (NEVER returns costs). */
export async function getLabOrderCustodyDetailOn(
  client: Pick<DbClient, "query">,
  orderId: number,
): Promise<LabOrderCustodyDetail | null> {
  const { rows: [order] } = await client.query<{
    id: number;
    patient_id: number;
    patient_name: string;
    patient_number: string | null;
    work_type: string;
    lab_name: string;
    party_id: number | null;
    status: string;
    priority: string;
    sent_date: Date;
    due_date: Date;
    requires_try_in: boolean | null;
    piece_location: LabPieceLocation | null;
    storage_drawer: string | null;
    storage_slot: string | null;
    custody_nurse_user_id: number | null;
    custody_nurse_name: string | null;
    coordinator_user_id: number | null;
    coordinator_name: string | null;
    closing_doctor_user_id: number | null;
    closing_doctor_name: string | null;
    next_action_code: string | null;
    next_action_due_at: Date | null;
    next_action_owner_user_id: number | null;
    next_action_owner_name: string | null;
    current_cycle_no: number;
    try_in_ready_at: Date | null;
    final_ready_at: Date | null;
    doctor_closed_at: Date | null;
    doctor_closed_by_name: string | null;
    doctor_closing_notes: string | null;
    agreement_snapshot: Record<string, unknown> | null;
  }>(
    `SELECT o.id, o.patient_id, p.full_name AS patient_name, p.patient_number,
            o.work_type, o.lab_name, o.party_id, o.status, o.priority, o.sent_date, o.due_date,
            o.requires_try_in, o.piece_location, o.storage_drawer, o.storage_slot,
            o.custody_nurse_user_id,
            COALESCE(NULLIF(TRIM(nu.display_name), ''), nu.username) AS custody_nurse_name,
            o.coordinator_user_id,
            COALESCE(NULLIF(TRIM(cu.display_name), ''), cu.username) AS coordinator_name,
            o.closing_doctor_user_id,
            COALESCE(NULLIF(TRIM(du.display_name), ''), du.username) AS closing_doctor_name,
            o.next_action_code, o.next_action_due_at, o.next_action_owner_user_id,
            COALESCE(NULLIF(TRIM(ou.display_name), ''), ou.username) AS next_action_owner_name,
            o.current_cycle_no, o.try_in_ready_at, o.final_ready_at,
            o.doctor_closed_at,
            COALESCE(NULLIF(TRIM(dcu.display_name), ''), dcu.username) AS doctor_closed_by_name,
            o.doctor_closing_notes, o.agreement_snapshot
       FROM lab_orders o
       JOIN patients p ON p.id = o.patient_id
       LEFT JOIN users nu ON nu.id = o.custody_nurse_user_id
       LEFT JOIN users cu ON cu.id = o.coordinator_user_id
       LEFT JOIN users du ON du.id = o.closing_doctor_user_id
       LEFT JOIN users ou ON ou.id = o.next_action_owner_user_id
       LEFT JOIN users dcu ON dcu.id = o.doctor_closed_by_user_id
      WHERE o.id = $1`,
    [orderId],
  );
  if (!order) return null;

  const [handoffsRes, apptsRes, contactsRes, exceptionsRes, nurseEff, coordEff, docEff] = await Promise.all([
    client.query<{
      id: string | number;
      cycle_no: number;
      stage_code: LabCustodyStageCode;
      applicability: "recorded" | "not_applicable";
      location_after: LabPieceLocation;
      storage_drawer: string | null;
      storage_slot: string | null;
      handed_by_user_id: number | null;
      handed_by_label: string | null;
      received_by_user_id: number | null;
      received_by_label: string | null;
      recorded_by_user_id: number;
      recorded_by_name: string;
      proof_kind: LabHandoffProofKind;
      paper_receipt_ref: string | null;
      courier_name: string | null;
      notes: string | null;
      occurred_at: Date;
    }>(
      `SELECT id, cycle_no, stage_code, applicability, location_after, storage_drawer, storage_slot,
              handed_by_user_id, handed_by_label, received_by_user_id, received_by_label,
              recorded_by_user_id, recorded_by_name, proof_kind, paper_receipt_ref, courier_name, notes, occurred_at
         FROM lab_custody_handoffs
        WHERE lab_order_id = $1
        ORDER BY cycle_no ASC, occurred_at ASC, id ASC`,
      [orderId],
    ),
    client.query<{
      id: number;
      scheduled_date: Date;
      scheduled_time: string;
      duration_minutes: number;
      lab_appointment_purpose: LabAppointmentPurpose;
      status: string;
      doctor_id: number | null;
      doctor_name: string | null;
    }>(
      `SELECT a.id, a.scheduled_date, a.scheduled_time::text, a.duration_minutes,
              a.lab_appointment_purpose, a.status, a.doctor_id, pt.name AS doctor_name
         FROM appointments a
         LEFT JOIN parties pt ON pt.id = a.doctor_id
        WHERE a.lab_order_id = $1
        ORDER BY a.scheduled_date DESC, a.scheduled_time DESC, a.id DESC`,
      [orderId],
    ),
    client.query<{
      id: string | number;
      target_kind: LabContactTargetKind;
      channel: LabContactChannel;
      outcome: LabContactOutcome;
      next_attempt_at: Date | null;
      notes: string | null;
      recorded_by_name: string;
      created_at: Date;
    }>(
      `SELECT id, target_kind, channel, outcome, next_attempt_at, notes, recorded_by_name, created_at
         FROM lab_contact_attempts
        WHERE lab_order_id = $1
        ORDER BY created_at DESC, id DESC
        LIMIT 50`,
      [orderId],
    ),
    client.query<{
      id: string | number;
      exception_code: LabExceptionCode;
      severity: "info" | "warning" | "critical";
      status: "open" | "acknowledged" | "resolved";
      escalated_to_owner: boolean;
      assigned_user_id: number | null;
      assigned_user_name: string | null;
      summary: string;
      detected_at: Date;
      resolved_at: Date | null;
      resolution_note: string | null;
    }>(
      `SELECT e.id, e.exception_code, e.severity, e.status, e.escalated_to_owner,
              e.assigned_user_id, COALESCE(NULLIF(TRIM(u.display_name), ''), u.username) AS assigned_user_name,
              e.summary, e.detected_at, e.resolved_at, e.resolution_note
         FROM lab_exceptions e
         LEFT JOIN users u ON u.id = e.assigned_user_id
        WHERE e.lab_order_id = $1
        ORDER BY (e.status = 'resolved') ASC, e.detected_at DESC, e.id DESC`,
      [orderId],
    ),
    resolveSubstituteFor(client, orderId, "custody_nurse", order.custody_nurse_user_id),
    resolveSubstituteFor(client, orderId, "coordinator", order.coordinator_user_id),
    resolveSubstituteFor(client, orderId, "closing_doctor", order.closing_doctor_user_id),
  ]);

  const recordedHandoffs = handoffsRes.rows.filter((h) => h.applicability === "recorded");
  const lastHandoff = recordedHandoffs.at(-1) ?? null;
  const currentReceived = (stage: "try_in_receive" | "final_receive") => hasPhysicalDrawer(order)
    && recordedHandoffs.some(h => h.cycle_no === order.current_cycle_no
      && h.stage_code === stage && h.location_after === "clinic_drawer");

  return {
    orderId: order.id,
    reference: `RX-${order.id}`,
    patientId: order.patient_id,
    patientName: order.patient_name,
    patientNumber: order.patient_number ?? null,
    workType: order.work_type,
    labName: order.lab_name,
    partyId: order.party_id ?? null,
    status: order.status,
    priority: order.priority,
    sentDate: dateYmd(order.sent_date),
    dueDate: dateYmd(order.due_date),
    requiresTryIn: order.requires_try_in,
    pieceLocation: order.piece_location,
    pieceLocationLabel: order.piece_location
      ? (LAB_PIECE_LOCATION_LABEL[order.piece_location] ?? order.piece_location)
      : "سجل تاريخي قبل نظام الحيازة",
    storageDrawer: order.storage_drawer ?? null,
    storageSlot: order.storage_slot ?? null,
    currentCycleNo: order.current_cycle_no,
    tryInReadyAt: order.try_in_ready_at ? order.try_in_ready_at.toISOString() : null,
    finalReadyAt: order.final_ready_at ? order.final_ready_at.toISOString() : null,
    currentFinalReceived: currentReceived("final_receive"),
    currentTryInReceived: currentReceived("try_in_receive"),
    doctorClosedAt: order.doctor_closed_at ? order.doctor_closed_at.toISOString() : null,
    doctorClosedByName: order.doctor_closed_by_name ?? null,
    doctorClosingNotes: order.doctor_closing_notes ?? null,
    nextActionCode: order.next_action_code ?? null,
    nextActionLabel: order.next_action_code ? (LAB_NEXT_ACTION_LABEL[order.next_action_code] ?? order.next_action_code) : null,
    nextActionDueAt: order.next_action_due_at ? order.next_action_due_at.toISOString() : null,
    nextActionOwnerUserId: order.next_action_owner_user_id ?? null,
    nextActionOwnerName: order.next_action_owner_name ?? null,
    lastHandedBy: lastHandoff?.handed_by_label ?? null,
    lastReceivedBy: lastHandoff?.received_by_label ?? lastHandoff?.recorded_by_name ?? null,
    responsibilities: {
      custodyNurse: {
        userId: order.custody_nurse_user_id,
        name: order.custody_nurse_name,
        effectiveUserId: nurseEff.effectiveUserId,
        effectiveName: nurseEff.effectiveName,
        substituteReason: nurseEff.reason,
      },
      coordinator: {
        userId: order.coordinator_user_id,
        name: order.coordinator_name,
        effectiveUserId: coordEff.effectiveUserId,
        effectiveName: coordEff.effectiveName,
        substituteReason: coordEff.reason,
      },
      closingDoctor: {
        userId: order.closing_doctor_user_id,
        name: order.closing_doctor_name,
        effectiveUserId: docEff.effectiveUserId,
        effectiveName: docEff.effectiveName,
        substituteReason: docEff.reason,
      },
    },
    handoffs: handoffsRes.rows.map((h) => ({
      id: Number(h.id),
      cycleNo: h.cycle_no,
      stageCode: h.stage_code,
      stageLabelAr: stageLabel(h.stage_code),
      applicability: h.applicability,
      locationAfter: h.location_after,
      storageDrawer: h.storage_drawer,
      storageSlot: h.storage_slot,
      handedByUserId: h.handed_by_user_id,
      handedByLabel: h.handed_by_label,
      receivedByUserId: h.received_by_user_id,
      receivedByLabel: h.received_by_label,
      recordedByUserId: h.recorded_by_user_id,
      recordedByName: h.recorded_by_name,
      proofKind: h.proof_kind,
      paperReceiptRef: h.paper_receipt_ref,
      courierName: h.courier_name,
      notes: h.notes,
      occurredAt: h.occurred_at.toISOString(),
    })),
    linkedAppointments: apptsRes.rows.map((a) => ({
      id: a.id,
      scheduledDate: dateYmd(a.scheduled_date),
      scheduledTime: a.scheduled_time.slice(0, 5),
      durationMinutes: a.duration_minutes,
      purpose: a.lab_appointment_purpose,
      status: a.status,
      needsCustodyReview: !isLegacyCustody(order) && !order.doctor_closed_at && order.status !== "cancelled"
        && a.lab_appointment_purpose === "final_delivery" && ["booked", "arrived", "in_visit"].includes(a.status)
        && !currentReceived("final_receive"),
      doctorId: a.doctor_id,
      doctorName: a.doctor_name,
    })),
    contactAttempts: contactsRes.rows.map((c) => ({
      id: Number(c.id),
      targetKind: c.target_kind,
      channel: c.channel,
      outcome: c.outcome,
      nextAttemptAt: c.next_attempt_at ? c.next_attempt_at.toISOString() : null,
      notes: c.notes,
      recordedByName: c.recorded_by_name,
      createdAt: c.created_at.toISOString(),
    })),
    exceptions: exceptionsRes.rows.map((e) => ({
      id: Number(e.id),
      code: e.exception_code,
      labelAr: LAB_EXCEPTION_LABEL[e.exception_code] ?? e.exception_code,
      severity: e.severity,
      status: e.status,
      escalatedToOwner: e.escalated_to_owner,
      assignedUserId: e.assigned_user_id,
      assignedUserName: e.assigned_user_name,
      summary: e.summary,
      detectedAt: e.detected_at.toISOString(),
      resolvedAt: e.resolved_at ? e.resolved_at.toISOString() : null,
      resolutionNote: e.resolution_note,
    })),
    agreementSnapshot: order.agreement_snapshot ?? null,
  };
}

/** Records one physical custody handoff (steps 1..8) or the 9th treating-doctor
 * sign-off atomically inside the caller's transaction, preserving repeatable
 * adjustment cycles without duplicating payables or overwriting history. */
export async function recordLabCustodyHandoffOn(
  client: DbClient,
  input: {
    orderId: number;
    stageCode: LabCustodyStageCode;
    applicability?: "recorded" | "not_applicable";
    proofKind?: LabHandoffProofKind;
    storageDrawer?: string | null;
    storageSlot?: string | null;
    handedByUserId?: number | null;
    handedByLabel?: string | null;
    receivedByUserId?: number | null;
    receivedByLabel?: string | null;
    paperReceiptRef?: string | null;
    courierName?: string | null;
    notes?: string | null;
    idempotencyKey?: string | null;
  },
  actor: LabCustodyActor,
): Promise<{ replayed: boolean; detail: LabOrderCustodyDetail }> {
  const { rows: [order] } = await client.query<{
    id: number;
    patient_id: number;
    status: string;
    party_id: number | null;
    cost_minor: string | null;
    cost_currency: string | null;
    base_amount_minor: string | null;
    exchange_rate: string | null;
    payable_id: number | null;
    financial_status: string | null;
    remake_original_id: number | null;
    work_type: string;
    details: string | null;
    due_date: Date;
    expense_category_id: number | null;
    expense_account_code: string | null;
    payable_account_code: string | null;
    is_posted: boolean | null;
    requires_try_in: boolean | null;
    piece_location: LabPieceLocation | null;
    current_cycle_no: number;
    custody_nurse_user_id: number | null;
    coordinator_user_id: number | null;
    closing_doctor_user_id: number | null;
    storage_drawer: string | null;
    storage_slot: string | null;
  }>(
    `SELECT id, patient_id, status, party_id, cost_minor, cost_currency, base_amount_minor, exchange_rate,
            payable_id, financial_status, remake_original_id, work_type, details, due_date,
            expense_category_id, expense_account_code, payable_account_code, is_posted,
            requires_try_in, piece_location, current_cycle_no,
            custody_nurse_user_id, coordinator_user_id, closing_doctor_user_id, storage_drawer, storage_slot
       FROM lab_orders
      WHERE id = $1
      FOR UPDATE`,
    [input.orderId],
  );
  if (!order) throw new LabOperationsCustodyError("lab_order_not_found", 404, "أمر المعمل غير موجود.");
  if (actor.canAccessPatient && !(await actor.canAccessPatient(order.patient_id))) {
    throw new LabOperationsCustodyError("lab_patient_forbidden", 403, "لا تملك صلاحية متابعة ملف هذا المريض.");
  }
  if (order.status === "cancelled") {
    throw new LabOperationsCustodyError("lab_order_cancelled", 409, "الأمر ملغى ولا يقبل حركات حيازة.");
  }

  const idemKey = cleanText(input.idempotencyKey, 120);
  const applicability = input.applicability === "not_applicable" ? "not_applicable" : "recorded";
  if (idemKey) {
    const { rows: [existingIdem] } = await client.query<{
      stage_code: string;
      applicability: string;
      notes: string | null;
    }>(
      `SELECT stage_code, applicability, notes
         FROM lab_custody_handoffs
        WHERE lab_order_id = $1 AND idempotency_key = $2`,
      [order.id, idemKey],
    );
    if (existingIdem) {
      if (existingIdem.stage_code !== input.stageCode || existingIdem.applicability !== applicability) {
        throw new LabOperationsCustodyError("lab_idempotency_conflict", 409, "استُخدم مفتاح عدم التكرار لعملية مختلفة سابقًا.");
      }
      const detail = await getLabOrderCustodyDetailOn(client, order.id);
      return { replayed: true, detail: detail! };
    }
  }

  if (applicability === "not_applicable") {
    if (input.stageCode !== "try_in_dispatch" && input.stageCode !== "try_in_receive") {
      throw new LabOperationsCustodyError("lab_stage_always_applicable", 400, "توصيف «لا ينطبق» متاح فقط لمراحل التجربة عندما يكون الطلب بلا تجربة.");
    }
    if (order.requires_try_in === true) {
      throw new LabOperationsCustodyError("lab_try_in_required", 409, "هذا الطلب محدد بأنه يتطلب تجربة؛ لا يمكن إسقاط مرحلة التجربة.");
    }
  }

  if (input.stageCode === "doctor_close") {
    const canClose = actor.mayCloseClinical ?? (actor.role === "doctor" || actor.role === "admin" || actor.isOwner === true);
    if (!canClose) {
      throw new LabOperationsCustodyError("lab_doctor_close_required", 403, "توقيع الإغلاق النهائي التاسع مقتصر على الطبيب أو المالك المخوّل.");
    }
    const finalReady = isLegacyCustody(order)
      ? order.status === "received" || order.status === "delivered"
      : await hasCurrentClinicReceipt(client, order, "final_receive");
    if (!finalReady) {
      throw new LabOperationsCustodyError("lab_final_not_received", 409, "لا يُغلق العمل قبل استلام القطعة النهائية في العيادة.");
    }
  }

  const drawer = cleanText(input.storageDrawer, 40);
  const slot = cleanText(input.storageSlot, 40);
  const notes = cleanText(input.notes, 600);
  const paperRef = cleanText(input.paperReceiptRef, 120);
  const courierName = cleanText(input.courierName, 120);
  const actorLabel = cleanText(actor.displayName, 120) ?? actor.username;

  if (applicability === "recorded" && (input.stageCode === "try_in_receive" || input.stageCode === "final_receive")) {
    if (!drawer || !slot) {
      throw new LabOperationsCustodyError("lab_drawer_slot_required", 400, "حدّد الدرج والخانة عند استلام القطعة داخل العيادة.");
    }
  }
  if (applicability === "recorded" && (input.stageCode === "lab_receive" || input.stageCode === "adjustment_receive")
    && input.proofKind === "courier_paper_signed" && !paperRef && !courierName) {
    throw new LabOperationsCustodyError("lab_paper_proof_required", 400, "وثّق رقم الإيصال الورقي أو اسم المندوب عند تأكيد استلام المعمل ورقيًا.");
  }

  const proofKind: LabHandoffProofKind = applicability === "not_applicable"
    ? "not_applicable_mark"
    : input.proofKind ?? (
      input.stageCode === "doctor_close"
        ? "doctor_clinical_signoff"
        : (input.stageCode === "lab_receive" || input.stageCode === "adjustment_receive")
          ? "courier_paper_signed"
          : "clinic_user_ack"
    );

  // Repeatable adjustment cycles: advance cycle_no cleanly without deleting prior cycle rows.
  let targetCycle = order.current_cycle_no;
  if (input.stageCode === "adjustment_dispatch") {
    targetCycle = order.current_cycle_no + 1;
  } else {
    const { rows: [existingStage] } = await client.query<{ id: number }>(
      `SELECT id FROM lab_custody_handoffs WHERE lab_order_id = $1 AND cycle_no = $2 AND stage_code = $3`,
      [order.id, targetCycle, input.stageCode],
    );
    if (existingStage) {
      throw new LabOperationsCustodyError("lab_stage_already_recorded", 409, "تم توثيق هذه المرحلة مسبقًا في الدورة الحالية؛ ابدأ دورة تعديل جديدة عند الحاجة.");
    }
  }

  const handedUser = input.handedByUserId ? await resolveActiveUser(client, input.handedByUserId) : null;
  const receivedUser = input.receivedByUserId ? await resolveActiveUser(client, input.receivedByUserId) : null;
  const handedLabel = cleanText(input.handedByLabel, 120) ?? handedUser?.name ?? actorLabel;
  const receivedLabel = cleanText(input.receivedByLabel, 120) ?? receivedUser?.name ?? null;

  let locationAfter: LabPieceLocation = order.piece_location ?? "clinic_prep";
  let nextStatus: string = order.status;
  let nextActionCode = "await_try_in_or_final";
  let nextOwnerId: number | null = order.coordinator_user_id ?? order.custody_nurse_user_id ?? null;
  let setTryInReady = false;
  let setFinalReady = false;
  let clearDrawer = false;

  if (applicability === "not_applicable") {
    locationAfter = order.piece_location ?? "at_lab";
    nextActionCode = "await_final_dispatch";
  } else if (input.stageCode === "clinic_dispatch") {
    locationAfter = "in_transit_to_lab";
    clearDrawer = true;
    if (order.status === "needed") nextStatus = "sent";
    nextActionCode = "confirm_lab_receipt";
    nextOwnerId = order.coordinator_user_id ?? order.custody_nurse_user_id;
  } else if (input.stageCode === "lab_receive" || input.stageCode === "adjustment_receive") {
    locationAfter = "at_lab";
    clearDrawer = true;
    if (order.status === "sent" || order.status === "received") nextStatus = "in_progress";
    nextActionCode = order.requires_try_in === false ? "await_final_dispatch" : "await_try_in_or_final";
    nextOwnerId = order.coordinator_user_id ?? order.closing_doctor_user_id;
  } else if (input.stageCode === "try_in_dispatch" || input.stageCode === "final_dispatch") {
    locationAfter = "in_transit_to_clinic";
    clearDrawer = true;
    nextActionCode = input.stageCode === "try_in_dispatch" ? "receive_try_in" : "receive_final_piece";
    nextOwnerId = order.custody_nurse_user_id ?? order.coordinator_user_id;
  } else if (input.stageCode === "try_in_receive") {
    locationAfter = "clinic_drawer";
    setTryInReady = true;
    nextActionCode = "book_try_in_appointment";
    nextOwnerId = order.coordinator_user_id ?? order.closing_doctor_user_id;
  } else if (input.stageCode === "adjustment_dispatch") {
    locationAfter = "in_transit_to_lab";
    clearDrawer = true;
    if (order.status !== "cancelled") nextStatus = "sent";
    nextActionCode = "confirm_adjustment_receipt";
    nextOwnerId = order.coordinator_user_id ?? order.custody_nurse_user_id;
  } else if (input.stageCode === "final_receive") {
    locationAfter = "clinic_drawer";
    setFinalReady = true;
    if (order.status !== "delivered") nextStatus = "received";
    nextActionCode = "book_final_delivery_appointment";
    nextOwnerId = order.coordinator_user_id ?? order.closing_doctor_user_id;
  } else if (input.stageCode === "doctor_close") {
    locationAfter = "delivered_to_patient";
    clearDrawer = true;
    nextStatus = "delivered";
    nextActionCode = "closed";
    nextOwnerId = null;
  }

  await client.query(
    `INSERT INTO lab_custody_handoffs (
       lab_order_id, cycle_no, stage_code, applicability, location_after,
       storage_drawer, storage_slot, handed_by_user_id, handed_by_label,
       received_by_user_id, received_by_label, recorded_by_user_id, recorded_by_name,
       proof_kind, paper_receipt_ref, courier_name, notes, idempotency_key
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
    [
      order.id, targetCycle, input.stageCode, applicability, locationAfter,
      clearDrawer ? null : (drawer ?? null), clearDrawer ? null : (slot ?? null),
      handedUser?.id ?? null, handedLabel,
      receivedUser?.id ?? null, receivedLabel,
      actor.userId, actorLabel,
      proofKind, paperRef, courierName, notes, idemKey,
    ],
  );

  await client.query(
    `UPDATE lab_orders
        SET status = $2,
            piece_location = $3,
            storage_drawer = CASE WHEN $4::boolean THEN NULL ELSE COALESCE($5::text, storage_drawer) END,
            storage_slot   = CASE WHEN $4::boolean THEN NULL ELSE COALESCE($6::text, storage_slot) END,
            current_cycle_no = $7,
            requires_try_in = CASE WHEN $8::boolean THEN FALSE ELSE requires_try_in END,
            try_in_ready_at = CASE WHEN $9::boolean THEN NOW() ELSE try_in_ready_at END,
            final_ready_at = CASE WHEN $10::boolean THEN NOW() ELSE final_ready_at END,
            received_at = CASE WHEN $10::boolean THEN COALESCE(received_at, NOW()) ELSE received_at END,
            delivered_at = CASE WHEN $11::boolean THEN COALESCE(delivered_at, NOW()) ELSE delivered_at END,
            doctor_closed_at = CASE WHEN $11::boolean THEN NOW() ELSE doctor_closed_at END,
            doctor_closed_by_user_id = CASE WHEN $11::boolean THEN $12::int ELSE doctor_closed_by_user_id END,
            doctor_closing_notes = CASE WHEN $11::boolean THEN COALESCE($13::text, doctor_closing_notes) ELSE doctor_closing_notes END,
            next_action_code = $14,
            next_action_owner_user_id = $15
      WHERE id = $1`,
    [
      order.id,
      nextStatus,
      locationAfter,
      clearDrawer,
      drawer,
      slot,
      targetCycle,
      applicability === "not_applicable",
      setTryInReady,
      setFinalReady,
      input.stageCode === "doctor_close",
      actor.userId,
      notes,
      nextActionCode,
      nextOwnerId,
    ],
  );

  // Maintain persistent exceptions without duplicating logic across stages.
  if (applicability === "recorded" && (input.stageCode === "clinic_dispatch" || input.stageCode === "adjustment_dispatch")) {
    await openOrTouchExceptionTx(client, {
      orderId: order.id,
      code: "dispatched_unconfirmed_by_lab",
      severity: "warning",
      assignedUserId: nextOwnerId,
      summary: `القطعة RX-${order.id} خرجت إلى المعمل (الدورة ${targetCycle}) ولم يؤكد المعمل أو المندوب استلامها بعد.`,
      details: { cycleNo: targetCycle, stageCode: input.stageCode },
    });
    await resolveExceptionsTx(client, order.id, ["arrived_without_appointment", "drawer_mismatch", "piece_missing"], actor, "أُعيدت القطعة إلى المعمل للتصنيع/التعديل.");
  } else if (applicability === "recorded" && (input.stageCode === "lab_receive" || input.stageCode === "adjustment_receive")) {
    await resolveExceptionsTx(client, order.id, ["dispatched_unconfirmed_by_lab"], actor, `توثيق استلام المعمل (${proofKind}).`);
  } else if (applicability === "recorded" && (input.stageCode === "try_in_receive" || input.stageCode === "final_receive")) {
    const neededPurpose: LabAppointmentPurpose = input.stageCode === "final_receive" ? "final_delivery" : "try_in";
    const { rows: [hasAppt] } = await client.query<{ id: number }>(
      `SELECT id FROM appointments WHERE lab_order_id = $1 AND lab_appointment_purpose = $2 AND status IN ('booked','arrived','in_visit') LIMIT 1`,
      [order.id, neededPurpose],
    );
    await resolveExceptionsTx(client, order.id, ["dispatched_unconfirmed_by_lab", "overdue_at_lab"], actor, "وصلت القطعة إلى العيادة وسُجّل الدرج.");
    if (!hasAppt) {
      await openOrTouchExceptionTx(client, {
        orderId: order.id,
        code: "arrived_without_appointment",
        severity: "warning",
        assignedUserId: order.coordinator_user_id ?? nextOwnerId,
        summary: `القطعة RX-${order.id} وصلت إلى الدرج (${drawer}/${slot}) وتحتاج حجز موعد (${neededPurpose === "final_delivery" ? "تركيب نهائي" : "تجربة"}).`,
        details: { neededPurpose, drawer, slot, cycleNo: targetCycle },
      });
    }
  } else if (input.stageCode === "doctor_close") {
    await resolveExceptionsTx(
      client,
      order.id,
      ["dispatched_unconfirmed_by_lab", "overdue_at_lab", "arrived_without_appointment", "drawer_mismatch", "piece_missing", "patient_absent_needs_reschedule", "doctor_absent_needs_reschedule"],
      actor,
      "أُغلق العمل سريريًا بتوقيع الطبيب التاسع.",
    );
  }

  // Only recognize payable once on final clinic receipt, never on try-in, adjustment cycles, or remakes.
  if (
    applicability === "recorded"
    && (input.stageCode === "final_receive" || input.stageCode === "doctor_close")
    && !order.payable_id
    && order.party_id
    && order.cost_minor != null
    && Number(order.cost_minor) > 0
    && order.remake_original_id === null
    && order.financial_status !== "exempt"
  ) {
    const savedMoney = savedLabPayableSnapshot(order);
    const { rows: payRows } = await client.query<{ id: number }>(
      `INSERT INTO payables (
         party_id, category, description, amount_minor, currency, exchange_rate,
         base_amount_minor, base_currency, lab_order_id, due_date, created_by,
         expense_category_id, expense_account_code, payable_account_code, is_posted
       ) VALUES ($1,'lab',$2,$3,$4,$5,$6,'YER',$7,$8::date,$9,$10,COALESCE($11,'5101'),COALESCE($12,'2101'),COALESCE($13,TRUE))
       ON CONFLICT (lab_order_id) WHERE lab_order_id IS NOT NULL DO NOTHING
       RETURNING id`,
      [
        order.party_id,
        `${order.work_type}${order.details ? ` — ${order.details}` : ""}`,
        savedMoney.costMinor,
        savedMoney.currency,
        savedMoney.exchangeRate,
        savedMoney.baseAmountMinor,
        order.id,
        dateYmd(order.due_date),
        actor.username,
        order.expense_category_id,
        order.expense_account_code,
        order.payable_account_code,
        order.is_posted,
      ],
    );
    if (!payRows[0]) {
      throw new LabFinancialBoundaryError("lab_payable_link_review", "يوجد التزام لهذا العمل دون ربط مطابق؛ راجع الربط المالي قبل الاستلام.");
    }
    await client.query(
      `UPDATE lab_orders SET payable_id = $1, financial_status = CASE WHEN COALESCE(is_posted, TRUE) THEN 'payable_created' ELSE 'pending_post' END WHERE id = $2`,
      [payRows[0].id, order.id],
    );
  }

  await insertLabTrackingTx(
    client,
    order.id,
    "custody_handoff",
    order.status,
    nextStatus,
    `${stageLabel(input.stageCode)} (دورة ${targetCycle}) — ${applicability === "not_applicable" ? "لا ينطبق" : LAB_PIECE_LOCATION_LABEL[locationAfter]}${drawer && slot ? ` [${drawer}/${slot}]` : ""}${notes ? ` | ${notes}` : ""}`,
    actor,
  );
  await insertAuditTx(
    client,
    "lab_order.custody_handoff",
    "lab_order",
    order.id,
    `RX-${order.id}`,
    { cycleNo: targetCycle, stageCode: input.stageCode, applicability, locationAfter, proofKind },
    actor,
  );

  const detail = await getLabOrderCustodyDetailOn(client, order.id);
  return { replayed: false, detail: detail! };
}

/** Assigns real system user accounts for Custody Nurse, Coordinator, and Closing Doctor. */
export async function assignLabResponsibilitiesOn(
  client: DbClient,
  input: {
    orderId: number;
    custodyNurseUserId?: number | null;
    coordinatorUserId?: number | null;
    closingDoctorUserId?: number | null;
    nextActionOwnerUserId?: number | null;
    requiresTryIn?: boolean | null;
  },
  actor: LabCustodyActor,
): Promise<LabOrderCustodyDetail> {
  const { rows: [order] } = await client.query<{ id: number; patient_id: number; status: string }>(
    `SELECT id, patient_id, status FROM lab_orders WHERE id = $1 FOR UPDATE`,
    [input.orderId],
  );
  if (!order) throw new LabOperationsCustodyError("lab_order_not_found", 404, "أمر المعمل غير موجود.");
  if (actor.canAccessPatient && !(await actor.canAccessPatient(order.patient_id))) {
    throw new LabOperationsCustodyError("lab_patient_forbidden", 403, "لا تملك صلاحية متابعة ملف هذا المريض.");
  }

  const nurse = input.custodyNurseUserId ? await resolveActiveUser(client, input.custodyNurseUserId) : null;
  const coord = input.coordinatorUserId ? await resolveActiveUser(client, input.coordinatorUserId) : null;
  const doc = input.closingDoctorUserId ? await resolveActiveUser(client, input.closingDoctorUserId) : null;
  const nextOwner = input.nextActionOwnerUserId ? await resolveActiveUser(client, input.nextActionOwnerUserId) : null;

  await client.query(
    `UPDATE lab_orders
        SET custody_nurse_user_id = CASE WHEN $2::boolean THEN $3::int ELSE custody_nurse_user_id END,
            coordinator_user_id = CASE WHEN $4::boolean THEN $5::int ELSE coordinator_user_id END,
            closing_doctor_user_id = CASE WHEN $6::boolean THEN $7::int ELSE closing_doctor_user_id END,
            next_action_owner_user_id = CASE WHEN $8::boolean THEN $9::int ELSE next_action_owner_user_id END,
            requires_try_in = CASE WHEN $10::boolean THEN $11::boolean ELSE requires_try_in END
      WHERE id = $1`,
    [
      order.id,
      input.custodyNurseUserId !== undefined,
      nurse?.id ?? null,
      input.coordinatorUserId !== undefined,
      coord?.id ?? null,
      input.closingDoctorUserId !== undefined,
      doc?.id ?? null,
      input.nextActionOwnerUserId !== undefined,
      nextOwner?.id ?? null,
      input.requiresTryIn !== undefined,
      input.requiresTryIn ?? null,
    ],
  );

  if (nurse || coord || doc) {
    await resolveExceptionsTx(client, order.id, ["unassigned_owner"], actor, "تعيين المسؤولين من حسابات النظام.");
  }
  await insertLabTrackingTx(client, order.id, "responsibility_assigned", order.status, order.status, "تحديث مسؤولي المتابعة والحيازة", actor);
  await insertAuditTx(
    client,
    "lab_order.responsibility_assign",
    "lab_order",
    order.id,
    `RX-${order.id}`,
    { custodyNurseUserId: nurse?.id ?? null, coordinatorUserId: coord?.id ?? null, closingDoctorUserId: doc?.id ?? null },
    actor,
  );
  return (await getLabOrderCustodyDetailOn(client, order.id))!;
}

/** Records a formal substitute handover when a primary custodian/coordinator/doctor is absent. */
export async function recordLabHandoverOn(
  client: DbClient,
  input: {
    roleKind: LabResponsibilityRole;
    orderId?: number | null;
    primaryUserId: number;
    substituteUserId: number;
    effectiveTo?: string | null;
    reason: string;
  },
  actor: LabCustodyActor,
): Promise<{ id: number }> {
  const reason = cleanText(input.reason, 400);
  if (!reason || reason.length < 3) {
    throw new LabOperationsCustodyError("handover_reason_required", 400, "سبب تحويل المسؤولية مطلوب (3 أحرف على الأقل).");
  }
  if (input.primaryUserId === input.substituteUserId) {
    throw new LabOperationsCustodyError("handover_same_user", 400, "البديل يجب أن يكون حسابًا مختلفًا عن المسؤول الأساسي.");
  }
  const primary = await resolveActiveUser(client, input.primaryUserId);
  const substitute = await resolveActiveUser(client, input.substituteUserId);

  if (input.orderId) {
    const { rows: [order] } = await client.query<{ patient_id: number; status: string }>(
      `SELECT patient_id, status FROM lab_orders WHERE id = $1 FOR UPDATE`,
      [input.orderId],
    );
    if (!order) throw new LabOperationsCustodyError("lab_order_not_found", 404, "أمر المعمل غير موجود.");
    if (actor.canAccessPatient && !(await actor.canAccessPatient(order.patient_id))) {
      throw new LabOperationsCustodyError("lab_patient_forbidden", 403, "لا تملك صلاحية على هذا الطلب.");
    }
    await insertLabTrackingTx(
      client,
      input.orderId,
      "responsibility_handover",
      order.status,
      order.status,
      `تحويل (${input.roleKind}) من ${primary.name} إلى ${substitute.name}: ${reason}`,
      actor,
    );
  }

  const { rows: [created] } = await client.query<{ id: string | number }>(
    `INSERT INTO lab_responsibility_handovers (
       role_kind, lab_order_id, primary_user_id, substitute_user_id, effective_to, reason, created_by_user_id
     ) VALUES ($1,$2,$3,$4,$5::timestamptz,$6,$7)
     RETURNING id`,
    [
      input.roleKind,
      input.orderId ?? null,
      primary.id,
      substitute.id,
      cleanText(input.effectiveTo, 60),
      reason,
      actor.userId,
    ],
  );

  await insertAuditTx(
    client,
    "lab_order.responsibility_handover",
    "lab_order",
    input.orderId ?? "clinic",
    input.orderId ? `RX-${input.orderId}` : "نطاق العيادة",
    { handoverId: Number(created.id), roleKind: input.roleKind, primaryUserId: primary.id, substituteUserId: substitute.id, reason },
    actor,
  );
  return { id: Number(created.id) };
}

function isLegacyCustody(order: { requires_try_in: boolean | null; piece_location: LabPieceLocation | null }) {
  return order.requires_try_in === null && order.piece_location === null;
}

function hasPhysicalDrawer(order: { piece_location: LabPieceLocation | null; storage_drawer: string | null; storage_slot: string | null }) {
  return order.piece_location === "clinic_drawer" && Boolean(order.storage_drawer?.trim() && order.storage_slot?.trim());
}

async function hasCurrentClinicReceipt(
  client: DbClient,
  order: { id: number; current_cycle_no: number; piece_location: LabPieceLocation | null; storage_drawer: string | null; storage_slot: string | null },
  stage: "try_in_receive" | "final_receive",
) {
  if (!hasPhysicalDrawer(order)) return false;
  const { rows: [receipt] } = await client.query<{ id: number }>(
    `SELECT id FROM lab_custody_handoffs WHERE lab_order_id = $1 AND cycle_no = $2 AND stage_code = $3
      AND applicability = 'recorded' AND location_after = 'clinic_drawer' LIMIT 1`,
    [order.id, order.current_cycle_no, stage],
  );
  return Boolean(receipt);
}

/** Books an appointment directly linked to `lab_order_id` + purpose, refusing
 * `final_delivery` until the current final piece is in the drawer; checks doctor slot overlap. */
export async function bookLabLinkedAppointmentOn(
  client: DbClient,
  input: {
    orderId: number;
    purpose: LabAppointmentPurpose;
    date: string;
    time: string;
    durationMinutes?: number;
    doctorId?: number | null;
    note?: string | null;
    idempotencyKey?: string | null;
  },
  actor: LabCustodyActor,
): Promise<{ replayed: boolean; appointmentId: number; detail: LabOrderCustodyDetail }> {
  if (actor.mayBookAppointment === false) {
    throw new LabOperationsCustodyError("appointment_forbidden", 403, "لا تملك صلاحية حجز المواعيد.");
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date) || !/^\d{2}:\d{2}(?::\d{2})?$/.test(input.time)) {
    throw new LabOperationsCustodyError("invalid_appointment_datetime", 400, "تاريخ أو وقت الموعد غير صالح.");
  }
  const duration = input.durationMinutes && input.durationMinutes >= 5 && input.durationMinutes <= 240 ? input.durationMinutes : 30;
  const { rows: [order] } = await client.query<{
    id: number;
    patient_id: number;
    doctor_id: number | null;
    status: string;
    work_type: string;
    requires_try_in: boolean | null;
    piece_location: LabPieceLocation | null;
    current_cycle_no: number;
    storage_drawer: string | null;
    storage_slot: string | null;
    coordinator_user_id: number | null;
    closing_doctor_user_id: number | null;
  }>(
    `SELECT id, patient_id, doctor_id, status, work_type, requires_try_in, piece_location,
            current_cycle_no, storage_drawer, storage_slot, coordinator_user_id, closing_doctor_user_id
       FROM lab_orders WHERE id = $1 FOR UPDATE`,
    [input.orderId],
  );
  if (!order) throw new LabOperationsCustodyError("lab_order_not_found", 404, "أمر المعمل غير موجود.");
  if (actor.canAccessPatient && !(await actor.canAccessPatient(order.patient_id))) {
    throw new LabOperationsCustodyError("lab_patient_forbidden", 403, "لا تملك صلاحية على ملف هذا المريض.");
  }
  if (order.status === "cancelled" || order.status === "delivered") {
    throw new LabOperationsCustodyError("lab_order_closed", 409, "لا يمكن حجز موعد لأمر معمل منتهٍ أو ملغى.");
  }

  // Piece readiness gating: try-in arrival NEVER unlocks final_delivery.
  const isLegacyUnmigrated = isLegacyCustody(order);
  if (input.purpose === "final_delivery") {
    const finalReady = isLegacyUnmigrated ? order.status === "received" : await hasCurrentClinicReceipt(client, order, "final_receive");
    if (!finalReady) {
      throw new LabOperationsCustodyError(
        "lab_piece_not_final_ready",
        409,
        "القطعة النهائية لم تصل للعيادة بعد؛ وصول التجربة لا يكفي لحجز موعد التركيب النهائي.",
      );
    }
  } else if (input.purpose === "try_in") {
    const tryInReady = isLegacyUnmigrated ? order.status === "received" : await hasCurrentClinicReceipt(client, order, "try_in_receive");
    if (!tryInReady) {
      throw new LabOperationsCustodyError("lab_piece_not_try_in_ready", 409, "قطعة التجربة لم تصل إلى درج العيادة بعد.");
    }
  }

  const idemKey = cleanText(input.idempotencyKey, 120);
  const { rows: [existingActive] } = await client.query<{
    id: number;
    scheduled_date: Date;
    scheduled_time: string;
    doctor_id: number | null;
    note: string | null;
  }>(
    `SELECT id, scheduled_date, scheduled_time::text, doctor_id, note
       FROM appointments
      WHERE lab_order_id = $1 AND lab_appointment_purpose = $2 AND status IN ('booked','arrived','in_visit')
      LIMIT 1`,
    [order.id, input.purpose],
  );
  if (existingActive) {
    if (idemKey) {
      const { rows: [idemRow] } = await client.query<{ id: number }>(
        `SELECT id FROM lab_contact_attempts WHERE lab_order_id = $1 AND idempotency_key = $2 LIMIT 1`,
        [order.id, `appt:${idemKey}`],
      );
      if (idemRow && dateYmd(existingActive.scheduled_date) === input.date && existingActive.scheduled_time.startsWith(input.time.slice(0, 5))) {
        return { replayed: true, appointmentId: existingActive.id, detail: (await getLabOrderCustodyDetailOn(client, order.id))! };
      }
    }
    throw new LabOperationsCustodyError("lab_appointment_already_booked", 409, "يوجد موعد نشط بالفعل لهذا الأمر بنفس الغرض (تجربة/تركيب نهائي).");
  }

  const doctorId = input.doctorId ?? order.doctor_id ?? null;
  if (doctorId) {
    const startMins = Number(input.time.slice(0, 2)) * 60 + Number(input.time.slice(3, 5));
    const endMins = startMins + duration;
    const { rows: conflicts } = await client.query<{ id: number }>(
      `SELECT id
         FROM appointments
        WHERE doctor_id = $1
          AND scheduled_date = $2::date
          AND status IN ('booked','arrived','in_visit')
          AND (EXTRACT(HOUR FROM scheduled_time)::int * 60 + EXTRACT(MINUTE FROM scheduled_time)::int) < $4
          AND (EXTRACT(HOUR FROM scheduled_time)::int * 60 + EXTRACT(MINUTE FROM scheduled_time)::int + duration_minutes) > $3
        LIMIT 1`,
      [doctorId, input.date, startMins, endMins],
    );
    if (conflicts[0]) {
      throw new LabOperationsCustodyError("doctor_slot_unavailable", 409, "الطبيب المسؤول مشغول بموعد آخر في هذا التوقيت.");
    }
  }

  const apptType = input.purpose === "final_delivery" ? "prosthetics" : "follow_up";
  const purposeLabel = input.purpose === "final_delivery" ? "تركيب نهائي" : input.purpose === "try_in" ? "تجربة معمل" : "فحص وتعديل";
  const fullNote = cleanText(input.note, 400) ?? `${purposeLabel}: ${order.work_type} — RX-${order.id}`;

  const createdAppt = await insertAppointmentOnClient(client, {
    patientId: order.patient_id,
    date: input.date,
    time: input.time.slice(0, 5),
    durationMinutes: duration,
    appointmentType: apptType,
    note: fullNote,
    doctorId,
    labOrderId: order.id,
    labAppointmentPurpose: input.purpose,
  });
  if (!createdAppt) {
    throw new LabOperationsCustodyError("appointment_create_failed", 500, "تعذّر إنشاء الموعد.");
  }

  if (idemKey) {
    await client.query(
      `INSERT INTO lab_contact_attempts (
         lab_order_id, appointment_id, target_kind, channel, outcome, notes, recorded_by_user_id, recorded_by_name, idempotency_key
       ) VALUES ($1,$2,'patient','phone_call','answered_booked',$3,$4,$5,$6)
       ON CONFLICT DO NOTHING`,
      [order.id, createdAppt.id, `تأكيد حجز موعد (${purposeLabel}) ليوم ${input.date} ${input.time.slice(0, 5)}`, actor.userId, cleanText(actor.displayName, 120) ?? actor.username, `appt:${idemKey}`],
    );
  }

  await client.query(
    `UPDATE lab_orders
        SET next_action_code = CASE WHEN $2 = 'final_delivery' THEN 'doctor_signoff_close' ELSE 'await_try_in_visit' END,
            next_action_due_at = ($3::date + $4::time)::timestamptz,
            next_action_owner_user_id = COALESCE(closing_doctor_user_id, next_action_owner_user_id)
      WHERE id = $1`,
    [order.id, input.purpose, input.date, input.time.slice(0, 5)],
  );

  await resolveExceptionsTx(
    client,
    order.id,
    ["arrived_without_appointment", "patient_absent_needs_reschedule", "doctor_absent_needs_reschedule"],
    actor,
    `حُجز موعد ${purposeLabel} (#${createdAppt.id}) ليوم ${input.date}.`,
  );
  await insertLabTrackingTx(client, order.id, "appointment_linked", order.status, order.status, `ربط موعد #${createdAppt.id} (${purposeLabel}) في ${input.date} ${input.time.slice(0, 5)}`, actor);
  await insertAuditTx(
    client,
    "lab_order.appointment_link",
    "lab_order",
    order.id,
    `RX-${order.id}`,
    { appointmentId: createdAppt.id, purpose: input.purpose, date: input.date, time: input.time.slice(0, 5), doctorId },
    actor,
  );
  return { replayed: false, appointmentId: createdAppt.id, detail: (await getLabOrderCustodyDetailOn(client, order.id))! };
}

/** Logs manual communication attempt or patient/doctor absence requiring reschedule (NEVER sends WhatsApp automatically). */
export async function recordLabContactAttemptOn(
  client: DbClient,
  input: {
    orderId: number;
    appointmentId?: number | null;
    targetKind: LabContactTargetKind;
    channel: LabContactChannel;
    outcome: LabContactOutcome;
    nextAttemptAt?: string | null;
    notes?: string | null;
    idempotencyKey?: string | null;
  },
  actor: LabCustodyActor,
): Promise<{ replayed: boolean; detail: LabOrderCustodyDetail }> {
  const { rows: [order] } = await client.query<{
    id: number;
    patient_id: number;
    status: string;
    coordinator_user_id: number | null;
  }>(
    `SELECT id, patient_id, status, coordinator_user_id FROM lab_orders WHERE id = $1 FOR UPDATE`,
    [input.orderId],
  );
  if (!order) throw new LabOperationsCustodyError("lab_order_not_found", 404, "أمر المعمل غير موجود.");
  if (actor.canAccessPatient && !(await actor.canAccessPatient(order.patient_id))) {
    throw new LabOperationsCustodyError("lab_patient_forbidden", 403, "لا تملك صلاحية على ملف هذا المريض.");
  }

  const idemKey = cleanText(input.idempotencyKey, 120);
  if (idemKey) {
    const { rows: [existing] } = await client.query<{ outcome: string }>(
      `SELECT outcome FROM lab_contact_attempts WHERE lab_order_id = $1 AND idempotency_key = $2`,
      [order.id, idemKey],
    );
    if (existing) {
      if (existing.outcome !== input.outcome) {
        throw new LabOperationsCustodyError("lab_idempotency_conflict", 409, "استُخدم مفتاح محاولة التواصل لنتيجة مختلفة سابقًا.");
      }
      return { replayed: true, detail: (await getLabOrderCustodyDetailOn(client, order.id))! };
    }
  }

  const notes = cleanText(input.notes, 500);
  const nextAt = cleanText(input.nextAttemptAt, 60);
  const actorName = cleanText(actor.displayName, 120) ?? actor.username;
  await client.query(
    `INSERT INTO lab_contact_attempts (
       lab_order_id, appointment_id, target_kind, channel, outcome, next_attempt_at, notes, recorded_by_user_id, recorded_by_name, idempotency_key
     ) VALUES ($1,$2,$3,$4,$5,$6::timestamptz,$7,$8,$9,$10)`,
    [order.id, input.appointmentId ?? null, input.targetKind, input.channel, input.outcome, nextAt, notes, actor.userId, actorName, idemKey],
  );

  if (input.outcome === "patient_absent_reschedule" || input.outcome === "doctor_absent_reschedule") {
    if (input.appointmentId) {
      const nextApptStatus = input.outcome === "patient_absent_reschedule" ? "no_show" : "cancelled";
      await client.query(
        `UPDATE appointments SET status = $2 WHERE id = $1 AND lab_order_id = $3 AND status IN ('booked','arrived')`,
        [input.appointmentId, nextApptStatus, order.id],
      );
    }
    const exCode: LabExceptionCode = input.outcome === "patient_absent_reschedule"
      ? "patient_absent_needs_reschedule"
      : "doctor_absent_needs_reschedule";
    await openOrTouchExceptionTx(client, {
      orderId: order.id,
      code: exCode,
      severity: "warning",
      assignedUserId: order.coordinator_user_id ?? actor.userId,
      summary: `${input.outcome === "patient_absent_reschedule" ? "تغيّب المريض" : "اعتذر/غاب الطبيب"} — الطلب RX-${order.id} بقي مفتوحًا وبانتظار إعادة الجدولة.`,
      details: { appointmentId: input.appointmentId ?? null, nextAttemptAt: nextAt },
    });
    await client.query(
      `UPDATE lab_orders
          SET next_action_code = 'reschedule_appointment',
              next_action_due_at = COALESCE($2::timestamptz, next_action_due_at),
              next_action_owner_user_id = COALESCE(coordinator_user_id, next_action_owner_user_id)
        WHERE id = $1`,
      [order.id, nextAt],
    );
  } else if (nextAt) {
    await client.query(`UPDATE lab_orders SET next_action_due_at = $2::timestamptz WHERE id = $1`, [order.id, nextAt]);
  }

  await insertLabTrackingTx(client, order.id, "contact_attempt", order.status, order.status, `تواصل (${input.targetKind}/${input.channel}): ${input.outcome}${notes ? ` — ${notes}` : ""}`, actor);
  await insertAuditTx(
    client,
    "lab_order.contact_attempt",
    "lab_order",
    order.id,
    `RX-${order.id}`,
    { targetKind: input.targetKind, channel: input.channel, outcome: input.outcome, appointmentId: input.appointmentId ?? null },
    actor,
  );
  return { replayed: false, detail: (await getLabOrderCustodyDetailOn(client, order.id))! };
}

/** Records end-of-day physical drawer reconciliation by the custody nurse, automatically
 * opening owner-escalated unresolved exceptions on any missing piece or drawer mismatch. */
export async function submitDailyLabPieceAuditOn(
  client: DbClient,
  input: {
    auditDate?: string;
    items: Array<{
      orderId: number;
      observedStatus: "present_matched" | "present_wrong_drawer" | "missing" | "unexpected_piece";
      observedDrawer?: string | null;
      observedSlot?: string | null;
      notes?: string | null;
    }>;
    notes?: string | null;
    idempotencyKey?: string | null;
  },
  actor: LabCustodyActor,
): Promise<{ replayed: boolean; auditId: number; expectedCount: number; matchedCount: number; discrepancyCount: number }> {
  const auditDate = input.auditDate && /^\d{4}-\d{2}-\d{2}$/.test(input.auditDate) ? input.auditDate : clinicTodayYmd();
  const idemKey = cleanText(input.idempotencyKey, 120);
  if (idemKey) {
    const { rows: [existing] } = await client.query<{ id: string | number; expected_count: number; matched_count: number; discrepancy_count: number }>(
      `SELECT id, expected_count, matched_count, discrepancy_count FROM lab_daily_piece_audits WHERE idempotency_key = $1`,
      [idemKey],
    );
    if (existing) {
      return {
        replayed: true,
        auditId: Number(existing.id),
        expectedCount: existing.expected_count,
        matchedCount: existing.matched_count,
        discrepancyCount: existing.discrepancy_count,
      };
    }
  }

  const { rows: expectedRows } = await client.query<{ id: number; storage_drawer: string | null; storage_slot: string | null }>(
    `SELECT id, storage_drawer, storage_slot
       FROM lab_orders
      WHERE piece_location = 'clinic_drawer' AND status <> 'cancelled' AND doctor_closed_at IS NULL
      ORDER BY id ASC`,
  );
  const expectedMap = new Map(expectedRows.map((r) => [r.id, r]));
  const submittedMap = new Map(input.items.map((item) => [item.orderId, item]));
  const combinedItems = [
    ...expectedRows.map((exp) => {
      const sub = submittedMap.get(exp.id);
      return {
        orderId: exp.id,
        expectedDrawer: exp.storage_drawer,
        expectedSlot: exp.storage_slot,
        observedStatus: sub?.observedStatus ?? ("missing" as const),
        observedDrawer: cleanText(sub?.observedDrawer, 40),
        observedSlot: cleanText(sub?.observedSlot, 40),
        notes: cleanText(sub?.notes, 300),
      };
    }),
    ...input.items
      .filter((item) => !expectedMap.has(item.orderId))
      .map((item) => ({
        orderId: item.orderId,
        expectedDrawer: null,
        expectedSlot: null,
        observedStatus: item.observedStatus,
        observedDrawer: cleanText(item.observedDrawer, 40),
        observedSlot: cleanText(item.observedSlot, 40),
        notes: cleanText(item.notes, 300),
      })),
  ];

  const expectedCount = expectedRows.length;
  const matchedCount = combinedItems.filter((i) => i.observedStatus === "present_matched").length;
  const discrepancies = combinedItems.filter((i) => i.observedStatus !== "present_matched");
  const actorName = cleanText(actor.displayName, 120) ?? actor.username;

  const { rows: [audit] } = await client.query<{ id: string | number }>(
    `INSERT INTO lab_daily_piece_audits (
       audit_date, conducted_by_user_id, conducted_by_name, expected_count, matched_count, discrepancy_count, notes, idempotency_key
     ) VALUES ($1::date,$2,$3,$4,$5,$6,$7,$8)
     RETURNING id`,
    [auditDate, actor.userId, actorName, expectedCount, matchedCount, discrepancies.length, cleanText(input.notes, 400), idemKey],
  );
  const auditId = Number(audit.id);

  for (const item of combinedItems) {
    const { rows: [exists] } = await client.query<{ id: number; status: string }>(
      `SELECT id, status FROM lab_orders WHERE id = $1`,
      [item.orderId],
    );
    if (!exists) continue;
    await client.query(
      `INSERT INTO lab_daily_piece_audit_items (
         audit_id, lab_order_id, expected_drawer, expected_slot, observed_status, observed_drawer, observed_slot, notes
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [auditId, item.orderId, item.expectedDrawer, item.expectedSlot, item.observedStatus, item.observedDrawer, item.observedSlot, item.notes],
    );
    if (item.observedStatus === "missing" || item.observedStatus === "present_wrong_drawer" || item.observedStatus === "unexpected_piece") {
      const code: LabExceptionCode = item.observedStatus === "missing" ? "piece_missing" : "drawer_mismatch";
      await openOrTouchExceptionTx(client, {
        orderId: item.orderId,
        code,
        severity: item.observedStatus === "missing" ? "critical" : "warning",
        escalatedToOwner: true,
        summary: item.observedStatus === "missing"
          ? `فقدان قطعة RX-${item.orderId} أثناء جرد نهاية الدوام (${item.expectedDrawer ?? "?"}/${item.expectedSlot ?? "?"}).`
          : `اختلاف درج/خانة للقطعة RX-${item.orderId}: المسجل (${item.expectedDrawer ?? "?"}/${item.expectedSlot ?? "?"}) والموجود (${item.observedDrawer ?? "?"}/${item.observedSlot ?? "?"}).`,
        details: { auditId, auditDate, observedStatus: item.observedStatus, observedDrawer: item.observedDrawer, observedSlot: item.observedSlot },
      });
    } else if (item.observedStatus === "present_matched") {
      await resolveExceptionsTx(client, item.orderId, ["drawer_mismatch", "piece_missing"], actor, `طابقت القطعة في جرد ${auditDate}.`);
    }
  }

  await insertAuditTx(
    client,
    "lab_order.daily_piece_audit",
    "lab_daily_piece_audit",
    auditId,
    `جرد ${auditDate}`,
    { auditDate, expectedCount, matchedCount, discrepancyCount: discrepancies.length },
    actor,
  );
  return { replayed: false, auditId, expectedCount, matchedCount, discrepancyCount: discrepancies.length };
}

/** Acknowledges or resolves a persistent lab exception; critical/owner-escalated exceptions
 * require Owner/Admin authority so alerts never disappear without authorized resolution. */
export async function updateLabExceptionOn(
  client: DbClient,
  input: { exceptionId: number; action: "acknowledge" | "resolve"; resolutionNote?: string | null },
  actor: LabCustodyActor,
): Promise<{ id: number; status: string }> {
  const { rows: [ex] } = await client.query<{
    id: string | number;
    lab_order_id: number;
    exception_code: LabExceptionCode;
    severity: string;
    escalated_to_owner: boolean;
    status: string;
    patient_id: number;
  }>(
    `SELECT e.id, e.lab_order_id, e.exception_code, e.severity, e.escalated_to_owner, e.status, o.patient_id
       FROM lab_exceptions e
       JOIN lab_orders o ON o.id = e.lab_order_id
      WHERE e.id = $1 FOR UPDATE OF e`,
    [input.exceptionId],
  );
  if (!ex) throw new LabOperationsCustodyError("lab_exception_not_found", 404, "الاستثناء غير موجود.");
  if (actor.canAccessPatient && !(await actor.canAccessPatient(ex.patient_id))) {
    throw new LabOperationsCustodyError("lab_patient_forbidden", 403, "لا تملك صلاحية على هذا المريض.");
  }
  if (input.action === "resolve") {
    const note = cleanText(input.resolutionNote, 400);
    if (!note || note.length < 3) {
      throw new LabOperationsCustodyError("resolution_note_required", 400, "سبب أو نتيجة المعالجة مطلوب لإغلاق الاستثناء.");
    }
    const mayResolveEscalated = actor.mayResolveOwnerExceptions ?? (actor.isOwner === true || actor.role === "admin");
    if ((ex.escalated_to_owner || ex.severity === "critical") && !mayResolveEscalated) {
      throw new LabOperationsCustodyError("owner_resolution_required", 403, "إغلاق فروقات الجرد والقطع المفقودة المصعّدة مقتصر على المالك أو المخوّل الصريح.");
    }
    await client.query(
      `UPDATE lab_exceptions SET status = 'resolved', resolved_at = NOW(), resolved_by_user_id = $2, resolution_note = $3 WHERE id = $1`,
      [ex.id, actor.userId, note],
    );
    await insertLabTrackingTx(client, ex.lab_order_id, "exception_resolved", null, null, `إغلاق استثناء ${LAB_EXCEPTION_LABEL[ex.exception_code]}: ${note}`, actor);
    await insertAuditTx(
      client,
      "lab_order.exception_resolve",
      "lab_order",
      ex.lab_order_id,
      `RX-${ex.lab_order_id}`,
      { exceptionId: Number(ex.id), exceptionCode: ex.exception_code, resolutionNote: note },
      actor,
    );
    return { id: Number(ex.id), status: "resolved" };
  }
  await client.query(`UPDATE lab_exceptions SET status = 'acknowledged' WHERE id = $1 AND status = 'open'`, [ex.id]);
  return { id: Number(ex.id), status: "acknowledged" };
}

/** Persists overdue/unconfirmed/unbooked exceptions inside a writable transaction. */
export async function syncLabExceptionsOn(client: DbClient): Promise<{ touched: number }> {
  const today = clinicTodayYmd();
  const { rows: overdue } = await client.query<{ id: number; coordinator_user_id: number | null; due_date: Date }>(
    `SELECT id, coordinator_user_id, due_date
       FROM lab_orders
      WHERE status IN ('sent','in_progress','remake') AND due_date < $1::date`,
    [today],
  );
  for (const row of overdue) {
    await openOrTouchExceptionTx(client, {
      orderId: row.id,
      code: "overdue_at_lab",
      severity: "warning",
      assignedUserId: row.coordinator_user_id,
      summary: `الطلب RX-${row.id} متأخر عن موعد استحقاق المعمل (${dateYmd(row.due_date)}).`,
      details: { dueDate: dateYmd(row.due_date) },
    });
  }
  return { touched: overdue.length };
}

/** Pure READ-ONLY operations dashboard (safe inside canonical REPEATABLE READ READ ONLY). */
export async function readLabOperationsDashboardOn(
  client: Pick<DbClient, "query">,
  clinicianPartyId: number | null = null,
): Promise<LabOperationsDashboardSnapshot> {
  const today = clinicTodayYmd();
  const scopeClause = clinicianPartyId ? ` AND o.doctor_id = $1` : "";
  const params: unknown[] = clinicianPartyId ? [clinicianPartyId] : [];

  const [ordersRes, exceptionsRes, auditRes, handoversRes, staffRes] = await Promise.all([
    client.query<{
      id: number;
      patient_id: number;
      patient_name: string;
      patient_number: string | null;
      work_type: string;
      lab_name: string;
      status: string;
      priority: string;
      due_date: Date;
      piece_location: LabPieceLocation | null;
      storage_drawer: string | null;
      storage_slot: string | null;
      next_action_code: string | null;
      next_action_owner_user_id: number | null;
      next_action_owner_name: string | null;
      try_in_ready_at: Date | null;
      final_ready_at: Date | null;
      doctor_id: number | null;
      custody_nurse_user_id: number | null;
      coordinator_user_id: number | null;
      closing_doctor_user_id: number | null;
      has_active_appt: boolean;
      can_book_try_in: boolean;
      can_book_final: boolean;
      open_exception_count: string;
    }>(
      `SELECT o.id, o.patient_id, p.full_name AS patient_name, p.patient_number,
              o.work_type, o.lab_name, o.status, o.priority, o.due_date,
              o.piece_location, o.storage_drawer, o.storage_slot,
              o.next_action_code, o.next_action_owner_user_id,
              COALESCE(NULLIF(TRIM(ou.display_name), ''), ou.username) AS next_action_owner_name,
              o.try_in_ready_at, o.final_ready_at, o.doctor_id,
              ${labCurrentReceiptSql("o", "try_in_receive")} AS can_book_try_in,
              ${labCurrentReceiptSql("o", "final_receive")} AS can_book_final,
              o.custody_nurse_user_id, o.coordinator_user_id, o.closing_doctor_user_id,
              EXISTS (
                SELECT 1 FROM appointments a
                 WHERE a.lab_order_id = o.id AND a.status IN ('booked','arrived','in_visit')
              ) AS has_active_appt,
              (SELECT COUNT(*)::text FROM lab_exceptions e WHERE e.lab_order_id = o.id AND e.status IN ('open','acknowledged')) AS open_exception_count
         FROM lab_orders o
         JOIN patients p ON p.id = o.patient_id
         LEFT JOIN users ou ON ou.id = o.next_action_owner_user_id
        WHERE o.status NOT IN ('cancelled','delivered')
          AND o.doctor_closed_at IS NULL${scopeClause}
        ORDER BY o.due_date ASC, o.id DESC
        LIMIT 250`,
      params,
    ),
    client.query<{
      id: string | number;
      lab_order_id: number;
      patient_name: string;
      exception_code: LabExceptionCode;
      severity: "info" | "warning" | "critical";
      status: "open" | "acknowledged";
      escalated_to_owner: boolean;
      assigned_user_id: number | null;
      assigned_user_name: string | null;
      summary: string;
      detected_at: Date;
    }>(
      `SELECT e.id, e.lab_order_id, p.full_name AS patient_name,
              e.exception_code, e.severity, e.status, e.escalated_to_owner,
              e.assigned_user_id, COALESCE(NULLIF(TRIM(u.display_name), ''), u.username) AS assigned_user_name,
              e.summary, e.detected_at
         FROM lab_exceptions e
         JOIN lab_orders o ON o.id = e.lab_order_id
         JOIN patients p ON p.id = o.patient_id
         LEFT JOIN users u ON u.id = e.assigned_user_id
        WHERE e.status IN ('open','acknowledged')${clinicianPartyId ? ` AND o.doctor_id = $1` : ""}
        ORDER BY e.escalated_to_owner DESC, (e.severity = 'critical') DESC, e.detected_at DESC
        LIMIT 120`,
      clinicianPartyId ? [clinicianPartyId] : [],
    ),
    client.query<{
      id: string | number;
      audit_date: Date;
      conducted_by_name: string;
      expected_count: number;
      matched_count: number;
      discrepancy_count: number;
      created_at: Date;
    }>(
      `SELECT id, audit_date, conducted_by_name, expected_count, matched_count, discrepancy_count, created_at
         FROM lab_daily_piece_audits
        ORDER BY audit_date DESC, id DESC
        LIMIT 1`,
    ),
    client.query<{
      id: string | number;
      role_kind: LabResponsibilityRole;
      lab_order_id: number | null;
      primary_user_id: number;
      primary_user_name: string;
      substitute_user_id: number;
      substitute_user_name: string;
      effective_from: Date;
      effective_to: Date | null;
      reason: string;
    }>(
      `SELECT h.id, h.role_kind, h.lab_order_id, h.primary_user_id,
              COALESCE(NULLIF(TRIM(pu.display_name), ''), pu.username) AS primary_user_name,
              h.substitute_user_id,
              COALESCE(NULLIF(TRIM(su.display_name), ''), su.username) AS substitute_user_name,
              h.effective_from, h.effective_to, h.reason
         FROM lab_responsibility_handovers h
         JOIN users pu ON pu.id = h.primary_user_id
         JOIN users su ON su.id = h.substitute_user_id
        WHERE h.closed_at IS NULL
        ORDER BY h.created_at DESC
        LIMIT 50`,
    ),
    client.query<{
      id: number;
      display_name: string;
      role: string;
      party_id: number | null;
    }>(
      `SELECT id, COALESCE(NULLIF(TRIM(display_name), ''), username) AS display_name, role, party_id
         FROM users
        WHERE is_active = TRUE
        ORDER BY display_name ASC, id ASC
        LIMIT 150`,
    ),
  ]);

  const toQueueRow = (r: (typeof ordersRes.rows)[number]): LabOperationsQueueRow => ({
    orderId: r.id,
    reference: `RX-${r.id}`,
    patientId: r.patient_id,
    patientName: r.patient_name,
    patientNumber: r.patient_number,
    workType: r.work_type,
    labName: r.lab_name,
    status: r.status,
    priority: r.priority,
    dueDate: dateYmd(r.due_date),
    pieceLocation: r.piece_location,
    pieceLocationLabel: r.piece_location ? (LAB_PIECE_LOCATION_LABEL[r.piece_location] ?? r.piece_location) : "غير محدد (قديم)",
    storageDrawer: r.storage_drawer,
    storageSlot: r.storage_slot,
    nextActionCode: r.next_action_code,
    nextActionLabel: r.next_action_code ? (LAB_NEXT_ACTION_LABEL[r.next_action_code] ?? r.next_action_code) : null,
    nextActionOwnerUserId: r.next_action_owner_user_id,
    nextActionOwnerName: r.next_action_owner_name,
    tryInReadyAt: r.try_in_ready_at ? r.try_in_ready_at.toISOString() : null,
    finalReadyAt: r.final_ready_at ? r.final_ready_at.toISOString() : null,
    canBookTryIn: r.can_book_try_in,
    canBookFinal: r.can_book_final,
    doctorId: r.doctor_id,
    openExceptionCount: Number(r.open_exception_count ?? 0),
  });

  const rows = ordersRes.rows;
  const overdueAtLab = rows
    .filter((r) => ["sent", "in_progress", "remake"].includes(r.status) && dateYmd(r.due_date) < today && r.piece_location !== "clinic_drawer")
    .map(toQueueRow);
  const arrivedWithoutAppointment = rows
    .filter((r) => (r.can_book_try_in || r.can_book_final) && !r.has_active_appt)
    .map(toQueueRow);
  const urgentToday = rows
    .filter((r) => r.priority === "urgent" || r.priority === "rush" || dateYmd(r.due_date) === today)
    .map(toQueueRow);

  const exceptions = exceptionsRes.rows.map((e) => ({
    id: Number(e.id),
    labOrderId: e.lab_order_id,
    reference: `RX-${e.lab_order_id}`,
    patientName: e.patient_name,
    exceptionCode: e.exception_code,
    labelAr: LAB_EXCEPTION_LABEL[e.exception_code] ?? e.exception_code,
    severity: e.severity,
    status: e.status,
    escalatedToOwner: e.escalated_to_owner,
    assignedUserId: e.assigned_user_id,
    assignedUserName: e.assigned_user_name,
    summary: e.summary,
    detectedAt: e.detected_at.toISOString(),
  }));

  const drawerPieces = rows
    .filter((r) => r.piece_location === "clinic_drawer")
    .map((r) => ({
      orderId: r.id,
      reference: `RX-${r.id}`,
      patientName: r.patient_name,
      workType: r.work_type,
      storageDrawer: r.storage_drawer,
      storageSlot: r.storage_slot,
      stageLabel: r.can_book_final ? "نهائي جاهز للتركيب" : r.can_book_try_in ? "تجربة جاهزة" : "في الدرج",
    }));

  return {
    today,
    queues: { overdueAtLab, arrivedWithoutAppointment, urgentToday },
    exceptions,
    shiftSummary: {
      openOrdersTotal: rows.length,
      atLabCount: rows.filter((r) => r.piece_location === "at_lab" || (!r.piece_location && ["sent", "in_progress", "remake"].includes(r.status))).length,
      inTransitCount: rows.filter((r) => r.piece_location === "in_transit_to_lab" || r.piece_location === "in_transit_to_clinic").length,
      inDrawerCount: drawerPieces.length,
      unbookedArrivedCount: arrivedWithoutAppointment.length,
      openExceptionCount: exceptions.length,
      ownerEscalatedCount: exceptions.filter((e) => e.escalatedToOwner).length,
      doctorFollowUps: rows.filter((r) => r.closing_doctor_user_id !== null || r.final_ready_at !== null || r.try_in_ready_at !== null).slice(0, 15).map(toQueueRow),
      coordinatorFollowUps: rows.filter((r) => !r.has_active_appt || dateYmd(r.due_date) <= today).slice(0, 15).map(toQueueRow),
      latestDailyAudit: auditRes.rows[0] ? {
        id: Number(auditRes.rows[0].id),
        auditDate: dateYmd(auditRes.rows[0].audit_date),
        conductedByName: auditRes.rows[0].conducted_by_name,
        expectedCount: auditRes.rows[0].expected_count,
        matchedCount: auditRes.rows[0].matched_count,
        discrepancyCount: auditRes.rows[0].discrepancy_count,
        createdAt: auditRes.rows[0].created_at.toISOString(),
      } : null,
    },
    drawerPieces,
    handovers: handoversRes.rows.map((h) => ({
      id: Number(h.id),
      roleKind: h.role_kind,
      labOrderId: h.lab_order_id,
      primaryUserId: h.primary_user_id,
      primaryUserName: h.primary_user_name,
      substituteUserId: h.substitute_user_id,
      substituteUserName: h.substitute_user_name,
      effectiveFrom: h.effective_from.toISOString(),
      effectiveTo: h.effective_to ? h.effective_to.toISOString() : null,
      reason: h.reason,
    })),
    staffDirectory: staffRes.rows.map((s) => ({
      id: s.id,
      displayName: s.display_name,
      role: s.role,
      partyId: s.party_id,
    })),
  };
}

/** Reads agreement SLAs, remake policy, and statement cadence for one lab party. */
export async function getLabAgreementOn(
  client: Pick<DbClient, "query">,
  partyId: number,
  options: { readonly includeCurrency?: boolean } = {},
): Promise<LabAgreementRecord | null> {
  const { rows: [party] } = await client.query<{ id: number; delivery_days: number; currency: string | null }>(
    `SELECT id, delivery_days, currency FROM parties WHERE id = $1 AND kind = 'lab'`,
    [partyId],
  );
  if (!party) return null;
  const { rows: [ag] } = await client.query<{
    party_id: number;
    work_turnaround_days: number;
    try_in_turnaround_days: number;
    adjustment_turnaround_days: number;
    glaze_turnaround_days: number;
    remake_policy: LabAgreementRemakePolicy;
    remake_warranty_days: number;
    statement_cadence: LabAgreementCadence;
    statement_day: number;
    currency: string;
    notes: string | null;
    updated_by: string | null;
    updated_at: Date;
  }>(
    `SELECT party_id, work_turnaround_days, try_in_turnaround_days, adjustment_turnaround_days,
            glaze_turnaround_days, remake_policy, remake_warranty_days, statement_cadence,
            statement_day, currency, notes, updated_by, updated_at
       FROM lab_agreements
      WHERE party_id = $1`,
    [partyId],
  );
  if (!ag) {
    return {
      partyId,
      workTurnaroundDays: party.delivery_days || 7,
      tryInTurnaroundDays: 3,
      adjustmentTurnaroundDays: 2,
      glazeTurnaroundDays: 2,
      remakePolicy: "free_if_lab_fault",
      remakeWarrantyDays: 30,
      statementCadence: "monthly",
      statementDay: 1,
      ...(options.includeCurrency ? { currency: party.currency || "YER" } : {}),
      notes: null,
      updatedBy: null,
      updatedAt: null,
      isDefault: true,
    };
  }
  return {
    partyId: ag.party_id,
    workTurnaroundDays: ag.work_turnaround_days,
    tryInTurnaroundDays: ag.try_in_turnaround_days,
    adjustmentTurnaroundDays: ag.adjustment_turnaround_days,
    glazeTurnaroundDays: ag.glaze_turnaround_days,
    remakePolicy: ag.remake_policy,
    remakeWarrantyDays: ag.remake_warranty_days,
    statementCadence: ag.statement_cadence,
    statementDay: ag.statement_day,
    ...(options.includeCurrency ? { currency: ag.currency } : {}),
    notes: ag.notes,
    updatedBy: ag.updated_by,
    updatedAt: ag.updated_at.toISOString(),
    isDefault: false,
  };
}

/** Upserts a laboratory's agreement terms without altering any historical order's cost. */
export async function upsertLabAgreementOn(
  client: DbClient,
  partyId: number,
  input: {
    workTurnaroundDays?: number;
    tryInTurnaroundDays?: number;
    adjustmentTurnaroundDays?: number;
    glazeTurnaroundDays?: number;
    remakePolicy?: LabAgreementRemakePolicy;
    remakeWarrantyDays?: number;
    statementCadence?: LabAgreementCadence;
    statementDay?: number;
    currency?: "YER" | "SAR" | "USD";
    notes?: string | null;
  },
  actor: LabCustodyActor,
  options: { readonly includeCurrency?: boolean } = {},
): Promise<LabAgreementRecord> {
  const { rows: [party] } = await client.query<{ id: number; delivery_days: number; currency: string }>(
    `SELECT id, delivery_days, currency FROM parties WHERE id = $1 AND kind = 'lab' FOR UPDATE`,
    [partyId],
  );
  if (!party) throw new LabOperationsCustodyError("laboratory_not_found", 404, "المختبر غير موجود.");
  const workDays = positiveInt(input.workTurnaroundDays) ?? party.delivery_days ?? 7;
  const tryInDays = positiveInt(input.tryInTurnaroundDays) ?? 3;
  const adjDays = positiveInt(input.adjustmentTurnaroundDays) ?? 2;
  const glazeDays = positiveInt(input.glazeTurnaroundDays) ?? 2;
  const warrantyDays = input.remakeWarrantyDays !== undefined && Number.isInteger(input.remakeWarrantyDays) && input.remakeWarrantyDays >= 0 && input.remakeWarrantyDays <= 365
    ? input.remakeWarrantyDays : 30;
  const cadence: LabAgreementCadence = input.statementCadence === "weekly" ? "weekly" : "monthly";
  const maxDay = cadence === "weekly" ? 7 : 31;
  const statementDay = positiveInt(input.statementDay) && positiveInt(input.statementDay)! <= maxDay ? positiveInt(input.statementDay)! : 1;
  const remakePolicy: LabAgreementRemakePolicy = input.remakePolicy && ["free_if_lab_fault", "shared_50_50", "full_charge_clinic_fault", "warranty_window"].includes(input.remakePolicy)
    ? input.remakePolicy : "free_if_lab_fault";
  const currency = input.currency && ["YER", "SAR", "USD"].includes(input.currency) ? input.currency : (party.currency === "SAR" || party.currency === "USD" ? party.currency : "YER");
  const notes = cleanText(input.notes, 600);

  await client.query(
    `INSERT INTO lab_agreements (
       party_id, work_turnaround_days, try_in_turnaround_days, adjustment_turnaround_days,
       glaze_turnaround_days, remake_policy, remake_warranty_days, statement_cadence,
       statement_day, currency, notes, updated_by, updated_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,NOW())
     ON CONFLICT (party_id) DO UPDATE SET
       work_turnaround_days = EXCLUDED.work_turnaround_days,
       try_in_turnaround_days = EXCLUDED.try_in_turnaround_days,
       adjustment_turnaround_days = EXCLUDED.adjustment_turnaround_days,
       glaze_turnaround_days = EXCLUDED.glaze_turnaround_days,
       remake_policy = EXCLUDED.remake_policy,
       remake_warranty_days = EXCLUDED.remake_warranty_days,
       statement_cadence = EXCLUDED.statement_cadence,
       statement_day = EXCLUDED.statement_day,
       currency = EXCLUDED.currency,
       notes = EXCLUDED.notes,
       updated_by = EXCLUDED.updated_by,
       updated_at = NOW()`,
    [partyId, workDays, tryInDays, adjDays, glazeDays, remakePolicy, warrantyDays, cadence, statementDay, currency, notes, actor.username],
  );
  await insertAuditTx(
    client,
    "lab.agreement.update",
    "party",
    partyId,
    `مختبر #${partyId}`,
    { workDays, tryInDays, adjDays, glazeDays, remakePolicy, warrantyDays, cadence, statementDay, currency },
    actor,
  );
  return (await getLabAgreementOn(client, partyId, options))!;
}
