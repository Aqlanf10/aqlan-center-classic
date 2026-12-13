import { createHash } from "node:crypto";
import type { DbClient } from "./db";
import {
  OWNER_HR_TRASH_RETENTION_DAYS,
} from "./owner-hr-trash-sql";
import {
  OWNER_RECORD_POLICY_CATALOG,
  ownerTrashModuleLabel,
  type OwnerPolicyActionType,
  type OwnerRecordEntityKind,
  type OwnerTrashModuleKey,
} from "./owner-trash-policy";

export class OwnerHrTrashError extends Error {
  constructor(
    public readonly code: string,
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "OwnerHrTrashError";
  }
}

export interface OwnerHrTrashImpactSnapshot {
  readonly staffId: number | null;
  readonly staffName: string | null;
  readonly contractNumber: string | null;
  readonly status: string;
  readonly linkedUserId: number | null;
  readonly linkedPartyId: number | null;
  readonly childDraftContractIds: readonly number[];
  readonly patientId?: number | null;
  readonly patientNumber?: string | null;
  readonly referenceNumber?: string | null;
  readonly extra?: Readonly<Record<string, unknown>>;
}

export interface OwnerHrTrashImpactPreview {
  readonly moduleKey: OwnerTrashModuleKey;
  readonly moduleLabelAr: string;
  readonly entityKind: OwnerRecordEntityKind;
  readonly entityLabelAr: string;
  readonly entityId: number;
  readonly entityLabel: string;
  readonly eligible: boolean;
  readonly retentionDays: number;
  readonly autoPurge: false;
  readonly recommendedAlternative: OwnerPolicyActionType | "none";
  readonly actionLabelAr: string;
  readonly willDisappearSummaryAr: string;
  readonly willRemainSummaryAr: string;
  readonly previewDigest: string;
  readonly impactSnapshot: OwnerHrTrashImpactSnapshot;
  readonly blockers: ReadonlyArray<{ readonly code: string; readonly message: string }>;
}

export interface StoredOwnerTrashItemRef {
  readonly entityKind: string;
  readonly entityId: number;
  readonly restoredAt: string | null;
}

function sha256Hex(payload: unknown): string {
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

function buildPreview(input: {
  entityKind: OwnerRecordEntityKind;
  entityId: number;
  entityLabel: string;
  eligible: boolean;
  recommendedAlternative: OwnerPolicyActionType | "none";
  actionLabelAr: string;
  willDisappearSummaryAr: string;
  willRemainSummaryAr: string;
  impactSnapshot: OwnerHrTrashImpactSnapshot;
  blockers: ReadonlyArray<{ readonly code: string; readonly message: string }>;
  digestState: unknown;
}): OwnerHrTrashImpactPreview {
  const spec = OWNER_RECORD_POLICY_CATALOG[input.entityKind];
  const previewDigest = sha256Hex({
    entityKind: input.entityKind,
    entityId: input.entityId,
    eligible: input.eligible,
    recommendedAlternative: input.recommendedAlternative,
    blockers: input.blockers.map((b) => b.code),
    digestState: input.digestState,
  });
  return {
    moduleKey: spec.moduleKey,
    moduleLabelAr: ownerTrashModuleLabel(spec.moduleKey),
    entityKind: input.entityKind,
    entityLabelAr: spec.entityLabelAr,
    entityId: input.entityId,
    entityLabel: input.entityLabel,
    eligible: input.eligible,
    retentionDays: OWNER_HR_TRASH_RETENTION_DAYS,
    autoPurge: false,
    recommendedAlternative: input.recommendedAlternative,
    actionLabelAr: input.actionLabelAr,
    willDisappearSummaryAr: input.willDisappearSummaryAr,
    willRemainSummaryAr: input.willRemainSummaryAr,
    previewDigest,
    impactSnapshot: input.impactSnapshot,
    blockers: input.blockers,
  };
}

function activeSetFor(items: readonly StoredOwnerTrashItemRef[], kind: OwnerRecordEntityKind): Set<number> {
  return new Set(
    items.filter((i) => i.restoredAt === null && i.entityKind === kind).map((i) => Number(i.entityId)),
  );
}

export async function evaluateOwnerEntityImpactOn(
  client: DbClient,
  s: string,
  ownerUserId: number,
  trashItems: readonly StoredOwnerTrashItemRef[],
  entityKind: OwnerRecordEntityKind,
  entityId: number,
  lockRows: boolean,
): Promise<OwnerHrTrashImpactPreview> {
  const lockSql = lockRows ? "FOR UPDATE" : "FOR SHARE";
  const activeContractTrash = activeSetFor(trashItems, "hr_contract");
  const activeStaffTrash = activeSetFor(trashItems, "hr_staff");
  const activePatientTrash = activeSetFor(trashItems, "patient");
  const activeAppointmentTrash = activeSetFor(trashItems, "appointment");
  const activeVisitTrash = activeSetFor(trashItems, "visit");
  const activeLabTrash = activeSetFor(trashItems, "lab_order");
  const blockers: Array<{ code: string; message: string }> = [];

  if (entityKind === "hr_contract") {
    const { rows: [contract] } = await client.query<{
      id: number;
      staff_id: number;
      parent_contract_id: number | null;
      contract_number: string;
      title: string;
      status: string;
      approved_at: Date | string | null;
      signed_at: Date | string | null;
      doctor_party_id: number | null;
      updated_at: Date | string | null;
    }>(
      `SELECT id, staff_id, parent_contract_id, contract_number, title, status, approved_at, signed_at, doctor_party_id, updated_at
         FROM ${s}.hr_contracts
        WHERE id = $1
        ${lockSql}`,
      [entityId],
    );
    if (!contract) {
      throw new OwnerHrTrashError("contract_not_found", 404, "العقد المطلوب غير موجود.");
    }
    const { rows: [staff] } = await client.query<{ full_name: string; user_id: number | null }>(
      `SELECT full_name, user_id FROM ${s}.hr_staff WHERE id = $1`,
      [contract.staff_id],
    );

    if (activeContractTrash.has(entityId)) {
      blockers.push({
        code: "already_in_trash",
        message: "هذا العقد موجود بالفعل في سلة محذوفات المالك.",
      });
    }
    if (
      (contract.status !== "draft" && contract.status !== "under_review")
      || contract.approved_at !== null
      || contract.signed_at !== null
    ) {
      blockers.push({
        code: "approved_contract_must_archive",
        message:
          "العقود والملاحق المعتمدة أو الموقّعة أو التاريخية لا تُنقل إلى سلة المحذوفات؛ استخدم إنهاء العقد أو الأرشفة لحفظ الأثر المالي والقانوني.",
      });
    }

    const { rows: addendaRows } = await client.query<{
      id: number;
      status: string;
      approved_at: Date | string | null;
    }>(
      `SELECT id, status, approved_at
         FROM ${s}.hr_contracts
        WHERE parent_contract_id = $1
        ORDER BY id ASC`,
      [entityId],
    );
    const nonDraftAddenda = addendaRows.filter(
      (a) => (a.status !== "draft" && a.status !== "under_review") || a.approved_at !== null,
    );
    if (nonDraftAddenda.length > 0) {
      blockers.push({
        code: "contract_has_approved_addenda",
        message: "يحتوي هذا العقد على ملاحق معتمدة؛ لا يمكن نقله إلى سلة المحذوفات.",
      });
    }

    const childDraftContractIds = addendaRows
      .map((a) => Number(a.id))
      .filter((id) => !activeContractTrash.has(id));
    const eligible = blockers.length === 0;
    const isAddendum = contract.parent_contract_id !== null;

    return buildPreview({
      entityKind: "hr_contract",
      entityId,
      entityLabel: `${contract.contract_number} — ${contract.title}${staff?.full_name ? ` (${staff.full_name})` : ""}`,
      eligible,
      recommendedAlternative: eligible ? "trash" : "archive_or_terminate",
      actionLabelAr: eligible
        ? isAddendum
          ? "نقل مسودة الملحق إلى السلة (30 يومًا)"
          : "نقل مسودة العقد إلى السلة (30 يومًا)"
        : "إنهاء العقد / الأرشفة",
      willDisappearSummaryAr: eligible
        ? "سيختفي العقد (وملاحقه المسودة فقط إن وُجدت) من قوائم العقود النشطة وتقارير الموارد البشرية مع بقاء المعرّف ورقم العقد محفوظين للاستعادة."
        : "لن يختفي العقد عبر السلة لكونه معتمدًا أو تاريخيًا؛ تغيّر حالته عبر مسار إنهاء التعاقد يبقي تاريخه وأثره المحاسبي كاملًا.",
      willRemainSummaryAr:
        "يبقى ملف الموظف الأصلي وجميع عقوده المعتمدة وسجل التدقيق محفوظين دون مسح، ولا يُعاد استخدام رقم العقد.",
      impactSnapshot: {
        staffId: Number(contract.staff_id),
        staffName: staff?.full_name ?? null,
        contractNumber: contract.contract_number,
        status: contract.status,
        linkedUserId: staff?.user_id === null || staff?.user_id === undefined ? null : Number(staff.user_id),
        linkedPartyId: contract.doctor_party_id === null ? null : Number(contract.doctor_party_id),
        childDraftContractIds,
      },
      blockers,
      digestState: {
        contractNumber: contract.contract_number,
        title: contract.title,
        staffName: staff?.full_name ?? null,
        status: contract.status,
        approvedAt: contract.approved_at ? String(contract.approved_at) : null,
        signedAt: contract.signed_at ? String(contract.signed_at) : null,
        updatedAt: contract.updated_at ? String(contract.updated_at) : null,
        childDraftContractIds,
      },
    });
  }

  if (entityKind === "hr_staff") {
    const { rows: [staff] } = await client.query<{
      id: number;
      full_name: string;
      job_title: string | null;
      work_status: string;
      user_id: number | null;
      updated_at: Date | string | null;
    }>(
      `SELECT id, full_name, job_title, work_status, user_id, updated_at
         FROM ${s}.hr_staff
        WHERE id = $1
        ${lockSql}`,
      [entityId],
    );
    if (!staff) {
      throw new OwnerHrTrashError("staff_not_found", 404, "ملف الموظف المطلوب غير موجود.");
    }

    const { rows: [linkRegs] } = await client.query<{
      has_acc_links: boolean;
      has_party_links: boolean;
    }>(
      `SELECT to_regclass($1) IS NOT NULL AS has_acc_links,
              to_regclass($2) IS NOT NULL AS has_party_links`,
      [`${s}.hr_staff_account_links`, `${s}.hr_staff_party_links`],
    );

    const openAccUserIds: number[] = [];
    if (staff.user_id !== null) openAccUserIds.push(Number(staff.user_id));
    if (linkRegs?.has_acc_links) {
      const { rows } = await client.query<{ user_id: number }>(
        `SELECT user_id FROM ${s}.hr_staff_account_links WHERE staff_id = $1 AND closed_at IS NULL`,
        [entityId],
      );
      for (const r of rows) {
        if (!openAccUserIds.includes(Number(r.user_id))) openAccUserIds.push(Number(r.user_id));
      }
    }

    if (openAccUserIds.includes(ownerUserId)) {
      blockers.push({
        code: "protected_owner_immutable",
        message: "ملف المالك المحمي مصون ولا يجوز نقله إلى سلة المحذوفات.",
      });
    } else if (openAccUserIds.length > 0) {
      blockers.push({
        code: "staff_has_linked_account",
        message:
          "ملف الموظف مرتبط بحساب دخول قائم؛ استخدم «إنهاء الخدمة» أو «تعليق الدخول الأمني» لحفظ سجل الهوية والتدقيق.",
      });
    }

    if (activeStaffTrash.has(entityId)) {
      blockers.push({
        code: "already_in_trash",
        message: "ملف الموظف هذا موجود بالفعل في سلة محذوفات المالك.",
      });
    }

    let linkedPartyId: number | null = null;
    if (linkRegs?.has_party_links) {
      const { rows: [pl] } = await client.query<{ party_id: number }>(
        `SELECT party_id FROM ${s}.hr_staff_party_links WHERE staff_id = $1 AND closed_at IS NULL LIMIT 1`,
        [entityId],
      );
      if (pl) linkedPartyId = Number(pl.party_id);
    }

    const { rows: staffContracts } = await client.query<{
      id: number;
      status: string;
      approved_at: Date | string | null;
      signed_at: Date | string | null;
    }>(
      `SELECT id, status, approved_at, signed_at
         FROM ${s}.hr_contracts
        WHERE staff_id = $1
        ORDER BY id ASC`,
      [entityId],
    );
    const nonDraftContracts = staffContracts.filter(
      (c) =>
        !activeContractTrash.has(Number(c.id))
        && ((c.status !== "draft" && c.status !== "under_review")
          || c.approved_at !== null
          || c.signed_at !== null),
    );
    if (nonDraftContracts.length > 0) {
      blockers.push({
        code: "staff_has_approved_contracts",
        message:
          "يملك هذا الموظف عقودًا معتمدة أو تاريخية؛ لا يُنقل إلى سلة المحذوفات بل يُنهى تعاقده أو يُؤرشف.",
      });
    }

    const { rows: [counts] } = await client.query<{
      payroll_cnt: number;
      attendance_cnt: number;
      leave_cnt: number;
    }>(
      `SELECT
         (SELECT COUNT(*)::int FROM ${s}.hr_payroll_items WHERE staff_id = $1) AS payroll_cnt,
         (SELECT COUNT(*)::int FROM ${s}.hr_attendance_records WHERE staff_id = $1) AS attendance_cnt,
         (SELECT COUNT(*)::int FROM ${s}.hr_leave_requests WHERE staff_id = $1) AS leave_cnt`,
      [entityId],
    );
    if (Number(counts?.payroll_cnt ?? 0) > 0) {
      blockers.push({
        code: "staff_has_payroll_history",
        message: "يملك هذا الموظف بنود رواتب مسجّلة؛ يُمنع نقله إلى سلة المحذوفات حفاظًا على الدفاتر المالية.",
      });
    }
    if (Number(counts?.attendance_cnt ?? 0) > 0 || Number(counts?.leave_cnt ?? 0) > 0) {
      blockers.push({
        code: "staff_has_workforce_records",
        message: "يملك هذا الموظف سجلات حضور أو إجازات مسجّلة؛ استخدم إنهاء الخدمة بدل سلة المحذوفات.",
      });
    }

    if (linkedPartyId !== null) {
      const { rows: [partyActivity] } = await client.query<{
        payables_cnt: number;
        appts_cnt: number;
        visits_cnt: number;
        treatments_cnt: number;
      }>(
        `SELECT
           (SELECT COUNT(*)::int FROM ${s}.payables WHERE party_id = $1) AS payables_cnt,
           (SELECT COUNT(*)::int FROM ${s}.appointments WHERE doctor_id = $1) AS appts_cnt,
           (SELECT COUNT(*)::int FROM ${s}.visits WHERE doctor_id = $1) AS visits_cnt,
           (SELECT COUNT(*)::int FROM ${s}.treatments WHERE doctor_id = $1) AS treatments_cnt`,
        [linkedPartyId],
      );
      const totalPartyRefs =
        Number(partyActivity?.payables_cnt ?? 0)
        + Number(partyActivity?.appts_cnt ?? 0)
        + Number(partyActivity?.visits_cnt ?? 0)
        + Number(partyActivity?.treatments_cnt ?? 0);
      if (totalPartyRefs > 0) {
        blockers.push({
          code: "staff_party_has_financial_or_clinical_records",
          message:
            "الجهة المرتبطة بهذا الملف تملك معاملات مالية أو سريرية؛ لا يُسمح بالحذف بل يُستخدم الأرشيف أو إنهاء الخدمة.",
        });
      }
    }

    const childDraftContractIds = staffContracts
      .filter((c) => !activeContractTrash.has(Number(c.id)) && (c.status === "draft" || c.status === "under_review"))
      .map((c) => Number(c.id));
    const eligible = blockers.length === 0;
    const isProtected = blockers.some((b) => b.code === "protected_owner_immutable");

    return buildPreview({
      entityKind: "hr_staff",
      entityId,
      entityLabel: `${staff.full_name}${staff.job_title ? ` (${staff.job_title})` : ""}`,
      eligible,
      recommendedAlternative: eligible
        ? "trash"
        : isProtected
          ? "protected_immutable"
          : "archive_or_terminate",
      actionLabelAr: eligible
        ? "نقل الملف إلى سلة المحذوفات (30 يومًا)"
        : isProtected
          ? "حساب المالك المحمي مصون"
          : "إنهاء الخدمة أو تعليق الدخول",
      willDisappearSummaryAr: eligible
        ? "سيختفي ملف الموظف ومسودات عقوده غير المعتمدة من قوائم الموارد البشرية مع إمكانية استعادتهما بالمعرّف الأصلي."
        : "لا يُخفى الملف عبر السلة لوجود حساب دخول أو عقود معتمدة أو تاريخ تشغيلي/مالي؛ يُدار عبر إنهاء الخدمة أو تعليق الدخول.",
      willRemainSummaryAr:
        "يبقى سجل التدقيق التاريخي وجميع العقود المعتمدة والمسيرات والبيانات السريرية والجهات دون أي تغيير.",
      impactSnapshot: {
        staffId: entityId,
        staffName: staff.full_name,
        contractNumber: null,
        status: staff.work_status,
        linkedUserId: openAccUserIds[0] ?? null,
        linkedPartyId,
        childDraftContractIds,
      },
      blockers,
      digestState: {
        workStatus: staff.work_status,
        openAccUserIds,
        linkedPartyId,
        payrollCnt: counts?.payroll_cnt ?? 0,
        attendanceCnt: counts?.attendance_cnt ?? 0,
        leaveCnt: counts?.leave_cnt ?? 0,
        childDraftContractIds,
        updatedAt: staff.updated_at ? String(staff.updated_at) : null,
      },
    });
  }

  if (entityKind === "patient") {
    const { rows: [patient] } = await client.query<{
      id: number;
      patient_number: string;
      full_name: string;
      phone: string | null;
      primary_doctor_id: number | null;
    }>(
      `SELECT id, patient_number, full_name, phone, primary_doctor_id
         FROM ${s}.patients
        WHERE id = $1
        ${lockSql}`,
      [entityId],
    );
    if (!patient) {
      throw new OwnerHrTrashError("patient_not_found", 404, "ملف المريض المطلوب غير موجود.");
    }
    if (activePatientTrash.has(entityId)) {
      blockers.push({ code: "already_in_trash", message: "ملف المريض موجود بالفعل في سلة محذوفات المالك." });
    }

    const { rows: [refs] } = await client.query<{
      invoices_cnt: number;
      payments_cnt: number;
      openings_cnt: number;
      visits_cnt: number;
      appts_cnt: number;
      docs_cnt: number;
      labs_cnt: number;
      plans_cnt: number;
      ortho_cnt: number;
      ceph_cnt: number;
      legacy_cnt: number;
      movements_cnt: number;
      history_cnt: number;
      rx_cnt: number;
    }>(
      `SELECT
         (SELECT COUNT(*)::int FROM ${s}.invoices WHERE patient_id = $1) AS invoices_cnt,
         (SELECT COUNT(*)::int FROM ${s}.payments WHERE patient_id = $1) AS payments_cnt,
         (SELECT COUNT(*)::int FROM ${s}.patient_opening_balances WHERE patient_id = $1) AS openings_cnt,
         (SELECT COUNT(*)::int FROM ${s}.visits WHERE patient_id = $1) AS visits_cnt,
         (SELECT COUNT(*)::int FROM ${s}.appointments WHERE patient_id = $1) AS appts_cnt,
         (SELECT COUNT(*)::int FROM ${s}.patient_documents WHERE patient_id = $1) AS docs_cnt,
         (SELECT COUNT(*)::int FROM ${s}.lab_orders WHERE patient_id = $1) AS labs_cnt,
         (SELECT COUNT(*)::int FROM ${s}.treatment_plans WHERE patient_id = $1) AS plans_cnt,
         (SELECT COUNT(*)::int FROM ${s}.ortho_cases WHERE patient_id = $1) AS ortho_cnt,
         (SELECT COUNT(*)::int FROM ${s}.ceph_analyses WHERE patient_id = $1) AS ceph_cnt,
         (SELECT COUNT(*)::int FROM ${s}.legacy_treatments WHERE patient_id = $1) AS legacy_cnt,
         (SELECT COUNT(*)::int FROM ${s}.inventory_movements WHERE patient_id = $1) AS movements_cnt,
         (SELECT COUNT(*)::int FROM ${s}.patient_medical_history WHERE patient_id = $1) AS history_cnt,
         (SELECT COUNT(*)::int FROM ${s}.prescriptions WHERE patient_id = $1) AS rx_cnt`,
      [entityId],
    );

    const financialRefs =
      Number(refs?.invoices_cnt ?? 0) +
      Number(refs?.payments_cnt ?? 0) +
      Number(refs?.openings_cnt ?? 0) +
      Number(refs?.legacy_cnt ?? 0) +
      Number(refs?.movements_cnt ?? 0);
    const clinicalRefs =
      Number(refs?.visits_cnt ?? 0) +
      Number(refs?.appts_cnt ?? 0) +
      Number(refs?.docs_cnt ?? 0) +
      Number(refs?.labs_cnt ?? 0) +
      Number(refs?.plans_cnt ?? 0) +
      Number(refs?.ortho_cnt ?? 0) +
      Number(refs?.ceph_cnt ?? 0) +
      Number(refs?.history_cnt ?? 0) +
      Number(refs?.rx_cnt ?? 0);

    if (financialRefs > 0) {
      blockers.push({
        code: "patient_has_financial_history",
        message: "يملك ملف المريض فواتير أو دفعات أو أرصدة مالية؛ يُمنع نقله إلى سلة المحذوفات نهائيًا.",
      });
    }
    if (clinicalRefs > 0) {
      blockers.push({
        code: "patient_has_clinical_history",
        message:
          "يملك ملف المريض زيارات أو مواعيد أو مستندات أو تقويم/مختبر؛ لا يُنقل للسلة (يمكن دمج المكرر غير المالي فقط عبر مسار الدمج).",
      });
    }

    const eligible = blockers.length === 0;
    const alt: OwnerPolicyActionType = eligible
      ? "trash"
      : financialRefs === 0
        ? "merge_duplicate"
        : "protected_immutable";

    return buildPreview({
      entityKind: "patient",
      entityId,
      entityLabel: `${patient.full_name} (${patient.patient_number})`,
      eligible,
      recommendedAlternative: eligible ? "none" : alt,
      actionLabelAr: eligible
        ? "نقل ملف المريض الفارغ إلى السلة (30 يومًا)"
        : financialRefs === 0
          ? "دمج في ملف آخر أو الإبقاء عليه"
          : "ملف محمي بسجل مالي وسريري",
      willDisappearSummaryAr: eligible
        ? "سيختفي الملف من دليل المرضى والبحث النشط مع احتفاظه برقمه ومعرّفه دون إعادة استخدام رقم الملف إطلاقًا."
        : "سيبقى الملف ظاهرًا ومحميًا لأن له سجلًا ماليًا أو سريريًا.",
      willRemainSummaryAr:
        "يبقى رقم الملف محجوزًا ولا يُمنح لأي مريض آخر، ويبقى سجل التدقيق محفوظًا.",
      impactSnapshot: {
        staffId: null,
        staffName: null,
        contractNumber: null,
        status: eligible ? "empty_unlinked" : "linked_history",
        linkedUserId: null,
        linkedPartyId: patient.primary_doctor_id ? Number(patient.primary_doctor_id) : null,
        childDraftContractIds: [],
        patientId: entityId,
        patientNumber: patient.patient_number,
        extra: { financialRefs, clinicalRefs },
      },
      blockers,
      digestState: { patientNumber: patient.patient_number, fullName: patient.full_name, phone: patient.phone, financialRefs, clinicalRefs },
    });
  }

  if (entityKind === "appointment") {
    const { rows: [appt] } = await client.query<{
      id: number;
      patient_id: number;
      doctor_id: number | null;
      scheduled_date: string;
      scheduled_time: string;
      status: string;
      arrived_at: Date | null;
      patient_name: string;
    }>(
      `SELECT a.id, a.patient_id, a.doctor_id, a.scheduled_date::text, a.scheduled_time::text, a.status, a.arrived_at, p.full_name AS patient_name
         FROM ${s}.appointments a
         JOIN ${s}.patients p ON p.id = a.patient_id
        WHERE a.id = $1
        ${lockRows ? "FOR UPDATE OF a" : "FOR SHARE OF a"}`,
      [entityId],
    );
    if (!appt) {
      throw new OwnerHrTrashError("appointment_not_found", 404, "الموعد المطلوب غير موجود.");
    }
    if (activeAppointmentTrash.has(entityId)) {
      blockers.push({ code: "already_in_trash", message: "هذا الموعد موجود بالفعل في سلة محذوفات المالك." });
    }
    const { rows: [visitLink] } = await client.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM ${s}.visits WHERE appointment_id = $1`,
      [entityId],
    );
    if (appt.arrived_at !== null || Number(visitLink?.cnt ?? 0) > 0) {
      blockers.push({
        code: "appointment_already_arrived",
        message: "تم تسجيل وصول هذا الموعد أو ربطه بزيارة فعلية؛ استخدم إلغاء الحالة بدل النقل للسلة.",
      });
    } else if (appt.status !== "booked") {
      blockers.push({
        code: "appointment_non_booked_status",
        message: `حالة الموعد الحالية (${appt.status}) ليست حجزًا قائمًا؛ الحالات التاريخية (ملغى/منتهٍ) لا تدخل السلة.`,
      });
    }

    const eligible = blockers.length === 0;
    return buildPreview({
      entityKind: "appointment",
      entityId,
      entityLabel: `موعد #${entityId} — ${appt.patient_name} (${appt.scheduled_date} ${String(appt.scheduled_time).slice(0, 5)})`,
      eligible,
      recommendedAlternative: eligible ? "none" : appt.arrived_at ? "protected_immutable" : "cancel_status",
      actionLabelAr: eligible
        ? "نقل الموعد إلى سلة المحذوفات (30 يومًا)"
        : "إلغاء الموعد / سجل حضور محفوظ",
      willDisappearSummaryAr: eligible
        ? "سيختفي الموعد من جدول اليوم ويُفرغ وقت الطبيب مؤقتًا مع التحقق من خلو الوقت عند استعادته."
        : "يبقى الموعد ضمن سجل الحضور والحالات التاريخية.",
      willRemainSummaryAr:
        "يبقى ملف المريض وجميع المواعيد الأخرى وسجل حالة المواعيد محفوظين.",
      impactSnapshot: {
        staffId: null,
        staffName: null,
        contractNumber: null,
        status: appt.status,
        linkedUserId: null,
        linkedPartyId: appt.doctor_id ? Number(appt.doctor_id) : null,
        childDraftContractIds: [],
        patientId: Number(appt.patient_id),
        extra: { scheduledDate: appt.scheduled_date, scheduledTime: String(appt.scheduled_time).slice(0, 5) },
      },
      blockers,
      digestState: {
        status: appt.status,
        arrivedAt: appt.arrived_at ? String(appt.arrived_at) : null,
        visitCount: visitLink?.cnt ?? 0,
        scheduledDate: appt.scheduled_date,
        scheduledTime: String(appt.scheduled_time).slice(0, 5),
      },
    });
  }

  if (entityKind === "visit") {
    const { rows: [visit] } = await client.query<{
      id: number;
      patient_id: number | null;
      patient_name: string;
      doctor_id: number | null;
      status: string;
      signed_at: Date | null;
      invoice_id: number | null;
    }>(
      `SELECT id, patient_id, patient_name, doctor_id, status, signed_at, invoice_id
         FROM ${s}.visits
        WHERE id = $1
        ${lockSql}`,
      [entityId],
    );
    if (!visit) {
      throw new OwnerHrTrashError("visit_not_found", 404, "الزيارة المطلوبة غير موجودة.");
    }
    if (activeVisitTrash.has(entityId)) {
      blockers.push({ code: "already_in_trash", message: "هذه الزيارة موجودة بالفعل في سلة محذوفات المالك." });
    }
    const { rows: [vRefs] } = await client.query<{
      proc_cnt: number;
      ortho_cnt: number;
      lab_cnt: number;
      intent_cnt: number;
    }>(
      `SELECT
         (SELECT COUNT(*)::int FROM ${s}.visit_procedures WHERE visit_id = $1) AS proc_cnt,
         (SELECT COUNT(*)::int FROM ${s}.ortho_adjustments WHERE visit_id = $1) AS ortho_cnt,
         (SELECT COUNT(*)::int FROM ${s}.lab_orders WHERE visit_id = $1) AS lab_cnt,
         (SELECT COUNT(*)::int FROM ${s}.lab_work_intents WHERE origin_visit_id = $1) AS intent_cnt`,
      [entityId],
    );
    if (visit.signed_at !== null) {
      blockers.push({ code: "visit_signed", message: "الزيارة موقّعة سريريًا ولا يجوز نقلها للسلة." });
    }
    if (visit.invoice_id !== null) {
      blockers.push({ code: "visit_invoiced", message: "الزيارة مرتبطة بفاتورة؛ أبطل الفاتورة من المسار المالي عند اللزوم ولا تحذف الزيارة." });
    }
    if (visit.status !== "waiting") {
      blockers.push({ code: "visit_not_waiting", message: `الزيارة بحالة (${visit.status})؛ تُنقل فقط زيارة الانتظار الفارغة قبل الدخول السريري.` });
    }
    const vRefSum =
      Number(vRefs?.proc_cnt ?? 0) +
      Number(vRefs?.ortho_cnt ?? 0) +
      Number(vRefs?.lab_cnt ?? 0) +
      Number(vRefs?.intent_cnt ?? 0);
    if (vRefSum > 0) {
      blockers.push({ code: "visit_has_clinical_work", message: "تحتوي الزيارة على إجراءات أو شدّات تقويم أو أعمال مختبر؛ محمية من السلة." });
    }

    const eligible = blockers.length === 0;
    return buildPreview({
      entityKind: "visit",
      entityId,
      entityLabel: `زيارة #${entityId} — ${visit.patient_name}`,
      eligible,
      recommendedAlternative: eligible ? "none" : "protected_immutable",
      actionLabelAr: eligible ? "نقل زيارة الانتظار إلى السلة (30 يومًا)" : "زيارة سريرية/مفوترة محمية",
      willDisappearSummaryAr: eligible
        ? "ستختفي زيارة الانتظار الفارغة من طابور اليوم مع بقاء ملف المريض."
        : "تبقى الزيارة محفوظة في السجل الطبي والمالي.",
      willRemainSummaryAr: "تبقى ملفات المرضى والفواتير وسجلات المختبر والتدقيق دون تغيير.",
      impactSnapshot: {
        staffId: null,
        staffName: null,
        contractNumber: null,
        status: visit.status,
        linkedUserId: null,
        linkedPartyId: visit.doctor_id ? Number(visit.doctor_id) : null,
        childDraftContractIds: [],
        patientId: visit.patient_id ? Number(visit.patient_id) : null,
      },
      blockers,
      digestState: { status: visit.status, signedAt: visit.signed_at, invoiceId: visit.invoice_id, vRefSum },
    });
  }

  if (entityKind === "lab_order") {
    const { rows: [order] } = await client.query<{
      id: number;
      patient_id: number;
      doctor_id: number | null;
      status: string;
      work_type: string;
      lab_name: string;
      lab_work_intent_id: string | null;
      payable_id: number | null;
      cost_minor: string | null;
      is_posted: boolean;
    }>(
      `SELECT id, patient_id, doctor_id, status, work_type, lab_name, lab_work_intent_id::text, payable_id, cost_minor::text, is_posted
         FROM ${s}.lab_orders
        WHERE id = $1
        ${lockSql}`,
      [entityId],
    );
    if (!order) {
      throw new OwnerHrTrashError("lab_order_not_found", 404, "أمر المختبر المطلوب غير موجود.");
    }
    if (activeLabTrash.has(entityId)) {
      blockers.push({ code: "already_in_trash", message: "أمر المختبر موجود بالفعل في سلة محذوفات المالك." });
    }
    if (order.lab_work_intent_id !== null) {
      blockers.push({
        code: "lab_order_intent_linked",
        message: "الأمر مرتبط بنية عمل موحّدة/فاتورة؛ يُدار عبر الإلغاء السريري ولا يُنقل للسلة.",
      });
    }
    if (order.payable_id !== null || order.is_posted || Number(order.cost_minor ?? 0) > 0) {
      blockers.push({
        code: "lab_order_financial_linked",
        message: "الأمر مرتبط بتكلفة مالية أو التزام معمل؛ استخدم الإلغاء والتسوية المالية.",
      });
    }
    if (order.status !== "needed") {
      blockers.push({
        code: "lab_order_dispatched_or_closed",
        message: `أمر المختبر بحالة (${order.status})؛ تُنقل فقط الطلبات بحالة needed قبل الإرسال والترحيل.`,
      });
    }

    const eligible = blockers.length === 0;
    return buildPreview({
      entityKind: "lab_order",
      entityId,
      entityLabel: `أمر مختبر #${entityId} — ${order.work_type} (${order.lab_name})`,
      eligible,
      recommendedAlternative: eligible ? "none" : order.status === "cancelled" || order.status === "delivered" ? "protected_immutable" : "cancel_status",
      actionLabelAr: eligible
        ? "نقل طلب المختبر غير المرسل إلى السلة (30 يومًا)"
        : "إلغاء الطلب / سجل مخبري محمي",
      willDisappearSummaryAr: eligible
        ? "سيختفي طلب المختبر غير المرسل من قائمة المختبر النشطة مع إمكانية استعادته بنفس المعرّف."
        : "يبقى أمر المختبر ضمن السجل السريري والمحاسبي للمركز.",
      willRemainSummaryAr: "لا يتأثر رصيد المعمل أو عمولات الأطباء أو ملف المريض.",
      impactSnapshot: {
        staffId: null,
        staffName: null,
        contractNumber: null,
        status: order.status,
        linkedUserId: null,
        linkedPartyId: order.doctor_id ? Number(order.doctor_id) : null,
        childDraftContractIds: [],
        patientId: Number(order.patient_id),
      },
      blockers,
      digestState: { status: order.status, intent: order.lab_work_intent_id, payableId: order.payable_id, costMinor: order.cost_minor, isPosted: order.is_posted },
    });
  }

  // ── Non-trashable Finance & Domain Policy Inspection ────────────────────────

  if (entityKind === "invoice") {
    const { rows: [inv] } = await client.query<{
      id: number;
      invoice_number: string;
      patient_id: number;
      status: string;
      total_minor: string;
      discount_minor: string;
      base_currency: string;
      full_name: string;
    }>(
      `SELECT i.id, i.invoice_number, i.patient_id, i.status, i.total_minor::text, i.discount_minor::text, i.base_currency, p.full_name
         FROM ${s}.invoices i
         JOIN ${s}.patients p ON p.id = i.patient_id
        WHERE i.id = $1`,
      [entityId],
    );
    if (!inv) throw new OwnerHrTrashError("invoice_not_found", 404, "الفاتورة المطلوبة غير موجودة.");

    const { rows: [payAgg] } = await client.query<{ cnt: number; net_paid_minor: string }>(
      `SELECT COUNT(*)::int AS cnt,
              COALESCE(SUM(CASE WHEN kind = 'refund' THEN -base_amount_minor ELSE base_amount_minor END), 0)::text AS net_paid_minor
         FROM ${s}.payments WHERE invoice_id = $1`,
      [entityId],
    );
    const { rows: [lineAgg] } = await client.query<{ corr_cnt: number; apr_cnt: number }>(
      `SELECT
         (SELECT COUNT(*)::int FROM ${s}.invoice_corrections WHERE original_invoice_id = $1 OR corrected_invoice_id = $1) AS corr_cnt,
         (SELECT COUNT(*)::int FROM ${s}.approved_agreement_principals WHERE invoice_id = $1) AS apr_cnt`,
      [entityId],
    );
    const netMinor = Math.max(0, Number(inv.total_minor) - Number(inv.discount_minor));
    const paidMinor = Number(payAgg?.net_paid_minor ?? 0);

    blockers.push({
      code: "posted_invoice_requires_void_or_correction",
      message:
        inv.status === "cancelled"
          ? `الفاتورة ${inv.invoice_number} ملغاة مسبقًا وتُحفظ تاريخيًا دون حذف أو إعادة استخدام لرقمها.`
          : `فواتير المرضى مرحّلة في الدفتر المالي منذ إنشائها (لا توجد مسودة غير مرحّلة)؛ الصافي ${netMinor} بعملة ${inv.base_currency} والمرتبط بها ${payAgg?.cnt ?? 0} سندات دفع. استخدم التصحيح أو الإبطال أو الأرشفة عند تمام السداد.`,
    });
    if (Number(lineAgg?.apr_cnt ?? 0) > 0) {
      blockers.push({
        code: "approved_agreement_principal_locked",
        message: "الفاتورة مرتبطة بأصل اتفاق علاج معتمد؛ تخضع لتعديل/إعادة تقييم الاتفاق لا الإلغاء المباشر.",
      });
    }

    const alt: OwnerPolicyActionType = inv.status === "cancelled" ? "protected_immutable" : "void_or_correct";
    return buildPreview({
      entityKind: "invoice",
      entityId,
      entityLabel: `${inv.invoice_number} — ${inv.full_name}`,
      eligible: false,
      recommendedAlternative: alt,
      actionLabelAr:
        inv.status === "cancelled"
          ? "فاتورة ملغاة تاريخية (محمية)"
          : paidMinor >= netMinor
            ? "تصحيح أو أرشفة الفاتورة"
            : "إبطال / تصحيح الفاتورة",
      willDisappearSummaryAr:
        "لن تُحذف الفاتورة أو تدخل سلة المحذوفات؛ الإبطال أو التصحيح يُسجّل فاتورةً مصحَّحة أو حالة «ملغاة» مع بقاء رقم الفاتورة الأصلي.",
      willRemainSummaryAr:
        "يبقى رقم الفاتورة محجوزًا ولا يُعاد استخدامه، وتبقى كافة سندات القبض المرتبطة وحسابات الصندوق متسقة.",
      impactSnapshot: {
        staffId: null,
        staffName: null,
        contractNumber: null,
        status: inv.status,
        linkedUserId: null,
        linkedPartyId: null,
        childDraftContractIds: [],
        patientId: Number(inv.patient_id),
        referenceNumber: inv.invoice_number,
        extra: { netMinor, paidMinor, currency: inv.base_currency, correctionsCount: lineAgg?.corr_cnt ?? 0 },
      },
      blockers,
      digestState: { status: inv.status, netMinor, paidMinor },
    });
  }

  if (entityKind === "payment") {
    const { rows: [pmt] } = await client.query<{
      id: number;
      receipt_number: string;
      patient_id: number;
      invoice_id: number | null;
      shift_id: number;
      kind: string;
      amount_minor: string;
      currency: string;
      reversal_of_id: number | null;
      full_name: string;
    }>(
      `SELECT py.id, py.receipt_number, py.patient_id, py.invoice_id, py.shift_id, py.kind, py.amount_minor::text, py.currency, py.reversal_of_id, p.full_name
         FROM ${s}.payments py
         JOIN ${s}.patients p ON p.id = py.patient_id
        WHERE py.id = $1`,
      [entityId],
    );
    if (!pmt) throw new OwnerHrTrashError("payment_not_found", 404, "سند القبض المطلوب غير موجود.");

    const { rows: [revAgg] } = await client.query<{ reversed_minor: string; open_shift_cnt: number }>(
      `SELECT
         COALESCE((SELECT SUM(amount_minor) FROM ${s}.payments WHERE reversal_of_id = $1 AND kind = 'refund'), 0)::text AS reversed_minor,
         (SELECT COUNT(*)::int FROM ${s}.cashier_shifts WHERE status = 'open') AS open_shift_cnt`,
      [entityId],
    );
    const amountMinor = Number(pmt.amount_minor);
    const reversedMinor = Number(revAgg?.reversed_minor ?? 0);
    const remainingMinor = Math.max(0, amountMinor - reversedMinor);
    const hasOpenShift = Number(revAgg?.open_shift_cnt ?? 0) > 0;

    blockers.push({
      code: "payment_receipt_posted_immutable",
      message:
        "سندات القبض مقفلة بمُشغّلات القاعدة (Append-Only) لحماية الصندوق ودفتر المريض وعمولات الأطباء؛ لا تُحذف ولا تُنقل إلى السلة.",
    });
    if (pmt.kind === "refund" || pmt.reversal_of_id !== null) {
      blockers.push({
        code: "payment_is_refund_reversal",
        message: "هذا المستند هو أصلًا قيد رد/عكس لسند آخر؛ لا يُعكس قيد الرد نفسه.",
      });
    } else if (remainingMinor <= 0) {
      blockers.push({
        code: "payment_already_fully_reversed",
        message: "تم عكس كامل قيمة هذا السند مسبقًا بسندات رد.",
      });
    } else if (!hasOpenShift) {
      blockers.push({
        code: "no_open_shift_for_counter_entry",
        message: "يلزم فتح وردية صندوق لتسجيل قيد الرد العكسي لسند القبض.",
      });
    }

    const canReverse = pmt.kind === "payment" && pmt.reversal_of_id === null && remainingMinor > 0 && hasOpenShift;
    return buildPreview({
      entityKind: "payment",
      entityId,
      entityLabel: `${pmt.receipt_number} — ${pmt.full_name} (${amountMinor} ${pmt.currency})`,
      eligible: false,
      recommendedAlternative: canReverse ? "reverse_counter_entry" : "protected_immutable",
      actionLabelAr: canReverse ? "إبطال / تصحيح سند القبض بقيد عكسي" : "سند قبض/رد محمي غير قابل للحذف",
      willDisappearSummaryAr:
        "يبقى السند الأصلي ظاهرًا في السجل المالي؛ التصحيح أو الإبطال يُنشئ سند رد عكسي يشير إلى الأصل ويُحدّث الصندوق والرصيد والعمولة تلقائيًا.",
      willRemainSummaryAr:
        "لا يُحذف رقم السند ولا يُعاد استخدامه، ويبقى أثر الورديات السابقة سليمًا.",
      impactSnapshot: {
        staffId: null,
        staffName: null,
        contractNumber: null,
        status: pmt.kind,
        linkedUserId: null,
        linkedPartyId: null,
        childDraftContractIds: [],
        patientId: Number(pmt.patient_id),
        referenceNumber: pmt.receipt_number,
        extra: { amountMinor, remainingMinor, currency: pmt.currency, invoiceId: pmt.invoice_id, hasOpenShift },
      },
      blockers,
      digestState: { kind: pmt.kind, remainingMinor, hasOpenShift },
    });
  }

  if (entityKind === "expense") {
    const { rows: [exp] } = await client.query<{
      id: number;
      voucher_number: string;
      category: string;
      party_id: number | null;
      party_kind: string | null;
      payee_text: string | null;
      payable_id: number | null;
      shift_id: number;
      shift_status: string;
      amount_minor: string;
      currency: string;
      reversal_of_id: number | null;
    }>(
      `SELECT e.id, e.voucher_number, e.category, e.party_id, pt.kind AS party_kind, e.payee_text, e.payable_id,
              e.shift_id, cs.status AS shift_status, e.amount_minor::text, e.currency, e.reversal_of_id
         FROM ${s}.expenses e
         JOIN ${s}.cashier_shifts cs ON cs.id = e.shift_id
         LEFT JOIN ${s}.parties pt ON pt.id = e.party_id
        WHERE e.id = $1`,
      [entityId],
    );
    if (!exp) throw new OwnerHrTrashError("expense_not_found", 404, "سند الصرف المطلوب غير موجود.");

    const { rows: [expChecks] } = await client.query<{
      voided_cnt: number;
      payroll_cnt: number;
      open_shift_cnt: number;
    }>(
      `SELECT
         (SELECT COUNT(*)::int FROM ${s}.expenses WHERE reversal_of_id = $1) AS voided_cnt,
         (SELECT COUNT(*)::int FROM ${s}.hr_payroll_disbursement_parts WHERE expense_id = $1)
           + (SELECT COUNT(*)::int FROM ${s}.hr_payroll_disbursements WHERE expense_id = $1) AS payroll_cnt,
         (SELECT COUNT(*)::int FROM ${s}.cashier_shifts WHERE status = 'open') AS open_shift_cnt`,
      [entityId],
    );

    const isPayable = exp.payable_id !== null || exp.party_kind === "lab" || exp.party_kind === "supplier";
    const isPayroll = Number(expChecks?.payroll_cnt ?? 0) > 0;
    const isAlreadyVoided = exp.reversal_of_id !== null || Number(expChecks?.voided_cnt ?? 0) > 0;

    blockers.push({
      code: "expense_voucher_posted_immutable",
      message:
        "سندات الصرف مقفلة بمُشغّلات القاعدة (Append-Only) ولا تُمحى ولا تُنقل إلى السلة؛ تُبطل فقط بقيد صرف معاكس موثّق السبب.",
    });

    let alt: OwnerPolicyActionType = "void_counter_voucher";
    if (isAlreadyVoided) {
      alt = "protected_immutable";
      blockers.push({
        code: "expense_already_voided",
        message: "سند الصرف مُبطل أصلًا أو هو قيد إبطال عكسي.",
      });
    } else if (isPayroll) {
      alt = "archive_or_terminate";
      blockers.push({
        code: "payroll_expense_must_reverse_via_payroll",
        message: "هذا السند ناتج عن صرف مسير رواتب؛ يُمنع إبطاله من الصندوق ويُعكس حصريًا من وحدة الموارد البشرية (المسير والصرف).",
      });
    } else if (!isPayable && exp.shift_status !== "open") {
      alt = "protected_immutable";
      blockers.push({
        code: "expense_original_shift_closed",
        message: "وردية سند الصرف النثري الأصلي مقفلة ومجرودة؛ لا يُبطل من الصندوق بعد إقفال ورديته.",
      });
    } else if (isPayable && Number(expChecks?.open_shift_cnt ?? 0) === 0) {
      alt = "protected_immutable";
      blockers.push({
        code: "no_open_shift_for_counter_voucher",
        message: "يلزم وجود وردية مفتوحة حاليًا لإثبات عكس سداد المورّد/المختبر دون المساس بالوردية المقفلة.",
      });
    }

    return buildPreview({
      entityKind: "expense",
      entityId,
      entityLabel: `${exp.voucher_number} — ${exp.payee_text || exp.category} (${Math.abs(Number(exp.amount_minor))} ${exp.currency})`,
      eligible: false,
      recommendedAlternative: alt,
      actionLabelAr:
        alt === "void_counter_voucher"
          ? "إبطال سند الصرف بقيد عكسي"
          : isPayroll
            ? "عكس من مسير الرواتب فقط"
            : "سند صرف محمي / مقفل الوردية",
      willDisappearSummaryAr:
        "لا يُحذف السند الأصلي؛ عند الإبطال يُضاف قيد صرف سالب يشير إلى السند الأصلي ويعيد تسوية الصندوق والالتزامات.",
      willRemainSummaryAr:
        "يبقى رقم السند وسجل التدقيق والورديات المقفلة محفوظين بدقة.",
      impactSnapshot: {
        staffId: null,
        staffName: null,
        contractNumber: null,
        status: exp.shift_status,
        linkedUserId: null,
        linkedPartyId: exp.party_id ? Number(exp.party_id) : null,
        childDraftContractIds: [],
        referenceNumber: exp.voucher_number,
        extra: { amountMinor: Number(exp.amount_minor), currency: exp.currency, isPayable, isPayroll, isAlreadyVoided },
      },
      blockers,
      digestState: { isAlreadyVoided, isPayroll, isPayable, shiftStatus: exp.shift_status },
    });
  }

  if (entityKind === "patient_document") {
    const { rows: [doc] } = await client.query<{
      id: number;
      patient_id: number;
      title: string;
      kind: string;
      removed_at: Date | null;
      ortho_lock_cnt: number;
    }>(
      `SELECT d.id, d.patient_id, d.title, d.kind, d.removed_at,
              (SELECT COUNT(*)::int FROM ${s}.ortho_adjustment_locks l WHERE l.document_id = d.id) AS ortho_lock_cnt
         FROM ${s}.patient_documents d
        WHERE d.id = $1`,
      [entityId],
    );
    if (!doc) throw new OwnerHrTrashError("document_not_found", 404, "المستند المطلوب غير موجود.");
    const locked = Number(doc.ortho_lock_cnt ?? 0) > 0;
    blockers.push({
      code: locked ? "document_locked_by_ortho" : "document_uses_soft_hide_archive",
      message: locked
        ? "هذا المستند/الصورة موثّق داخل جلسة تقويم موقّعة ومقفل عن الإزالة."
        : doc.removed_at
          ? "هذا المستند مخفي ومؤرشف بالفعل مع بقاء ملفه الأصلي محفوظًا."
          : "المستندات الطبية تستخدم الأرشفة/الإخفاء الناعم (removed_at) عبر مسار المستندات مع حفظ الملف الأصلي (SHA-256) وسجل التدقيق.",
    });
    return buildPreview({
      entityKind: "patient_document",
      entityId,
      entityLabel: `${doc.title} (${doc.kind})`,
      eligible: false,
      recommendedAlternative: locked || doc.removed_at ? "protected_immutable" : "archive_deactivate",
      actionLabelAr: locked ? "مستند تقويم مقفل (محمي)" : doc.removed_at ? "مؤرشف مسبقًا" : "إخفاء / أرشفة المرفق الطبي",
      willDisappearSummaryAr: locked ? "لن يختفي المستند." : "يُوسم المرفق كمخفي في واجهة المريض دون محو بياناته أو ملفه الفيزيائي.",
      willRemainSummaryAr: "يبقى أصل الملف المرمز على القرص وسجل المريض والتدقيق.",
      impactSnapshot: {
        staffId: null,
        staffName: null,
        contractNumber: null,
        status: doc.removed_at ? "hidden" : "active",
        linkedUserId: null,
        linkedPartyId: null,
        childDraftContractIds: [],
        patientId: Number(doc.patient_id),
      },
      blockers,
      digestState: { removedAt: doc.removed_at, locked },
    });
  }

  if (entityKind === "party") {
    const { rows: [party] } = await client.query<{
      id: number;
      name: string;
      kind: string;
      is_active: boolean;
      lab_cnt: number;
      pay_cnt: number;
    }>(
      `SELECT pt.id, pt.name, pt.kind, pt.is_active,
              (SELECT COUNT(*)::int FROM ${s}.lab_orders lo WHERE lo.party_id = pt.id) AS lab_cnt,
              (SELECT COUNT(*)::int FROM ${s}.payables py WHERE py.party_id = pt.id) AS pay_cnt
         FROM ${s}.parties pt
        WHERE pt.id = $1`,
      [entityId],
    );
    if (!party) throw new OwnerHrTrashError("party_not_found", 404, "الجهة المطلوبة غير موجودة.");
    const isInternal = party.kind === "doctor" || party.kind === "employee";
    blockers.push({
      code: isInternal ? "internal_party_managed_via_hr" : "external_party_uses_deactivation",
      message: isInternal
        ? "الجهة الداخلية (طبيب/موظف) ترتبط بالموارد البشرية وتُدار عبر إنهاء الخدمة لتفادي كسر السجلات الطبية والعمولات."
        : `الجهة الخارجية تملك ${(party.lab_cnt ?? 0) + (party.pay_cnt ?? 0)} سجل/التزام؛ لا تُنقل للسلة بل تُعطّل (isActive=false) أو تُحذف عبر مسار المعامل عند خلوها تمامًا.`,
    });
    return buildPreview({
      entityKind: "party",
      entityId,
      entityLabel: `${party.name} (${party.kind})`,
      eligible: false,
      recommendedAlternative: isInternal ? "archive_or_terminate" : "archive_deactivate",
      actionLabelAr: isInternal ? "إنهاء الخدمة من الموارد البشرية" : party.is_active ? "إيقاف / أرشفة الجهة" : "جهة معطّلة (محفوظة)",
      willDisappearSummaryAr: "يبقى السجل التاريخي للجهة وتختفي فقط من قوائم الاختيار النشطة عند الإيقاف.",
      willRemainSummaryAr: "تبقى كشوف الحساب والفواتير وأوامر المختبر وسجل العمولات كاملة.",
      impactSnapshot: {
        staffId: null,
        staffName: null,
        contractNumber: null,
        status: party.is_active ? "active" : "inactive",
        linkedUserId: null,
        linkedPartyId: Number(party.id),
        childDraftContractIds: [],
      },
      blockers,
      digestState: { kind: party.kind, isActive: party.is_active },
    });
  }

  if (entityKind === "user") {
    const { rows: [user] } = await client.query<{
      id: number;
      username: string;
      display_name: string | null;
      role: string;
      is_active: boolean;
    }>(
      `SELECT id, username, display_name, role, is_active FROM ${s}.users WHERE id = $1`,
      [entityId],
    );
    if (!user) throw new OwnerHrTrashError("user_not_found", 404, "حساب المستخدم غير موجود.");
    const isProtected = user.id === ownerUserId;
    blockers.push({
      code: isProtected ? "protected_owner_immutable" : "user_account_uses_suspension_or_deactivation",
      message: isProtected
        ? "حساب المالك المحمي مصون ولا يجوز تعطيله أو حذفه."
        : "حسابات الدخول لا تُنقل إلى السلة ولا تُحذف حفاظًا على هوية الفاعل في التدقيق والهوية الموحّدة؛ يُستخدم تعليق الدخول الأمني أو الإيقاف.",
    });
    return buildPreview({
      entityKind: "user",
      entityId,
      entityLabel: `${user.display_name || user.username} (@${user.username})`,
      eligible: false,
      recommendedAlternative: isProtected ? "protected_immutable" : "archive_deactivate",
      actionLabelAr: isProtected ? "حساب المالك المحمي (محمي)" : "تعليق الدخول الأمني / إيقاف الحساب",
      willDisappearSummaryAr: isProtected ? "لن يتأثر حساب المالك." : "يتوقف تسجيل دخول الحساب فورًا دون فقدان سجلاته.",
      willRemainSummaryAr: "تبقى كافة سجلات التدقيق والفواتير والتواقيع المنسوبة للمستخدم.",
      impactSnapshot: {
        staffId: null,
        staffName: null,
        contractNumber: null,
        status: user.is_active ? "active" : "inactive",
        linkedUserId: Number(user.id),
        linkedPartyId: null,
        childDraftContractIds: [],
      },
      blockers,
      digestState: { isActive: user.is_active, isProtected },
    });
  }

  if (entityKind === "audit_log") {
    blockers.push({
      code: "audit_log_immutable",
      message: "سجل التدقيق محمي بصورة مطلقة ولا يُحذف أو يُنقل إلى السلة بأي صلاحية.",
    });
    return buildPreview({
      entityKind: "audit_log",
      entityId,
      entityLabel: `سجل تدقيق #${entityId}`,
      eligible: false,
      recommendedAlternative: "protected_immutable",
      actionLabelAr: "سجل تدقيق محمي (ممنوع الحذف)",
      willDisappearSummaryAr: "لا يمكن إخفاء أو تعديل سجل التدقيق.",
      willRemainSummaryAr: "يبقى السجل كاملًا ومقروءًا لرقابة المالك.",
      impactSnapshot: {
        staffId: null,
        staffName: null,
        contractNumber: null,
        status: "immutable",
        linkedUserId: null,
        linkedPartyId: null,
        childDraftContractIds: [],
      },
      blockers,
      digestState: { immutable: true },
    });
  }

  // Remaining manageable catalog/settings/clinical/inventory/procurement entities — honest live DB inspection
  return evaluateCatalogOrImmutableEntityOn(client, s, entityKind, entityId, blockers);
}

async function evaluateCatalogOrImmutableEntityOn(
  client: DbClient,
  s: string,
  entityKind: OwnerRecordEntityKind,
  entityId: number,
  blockers: Array<{ code: string; message: string }>,
): Promise<OwnerHrTrashImpactPreview> {
  const spec = OWNER_RECORD_POLICY_CATALOG[entityKind];
  let entityLabel = `${spec.entityLabelAr} #${entityId}`;
  let status = "active";
  let alt: OwnerPolicyActionType = "protected_immutable";

  if (entityKind === "inventory_item") {
    const { rows: [row] } = await client.query<{ name: string; is_active: boolean }>(
      `SELECT name, is_active FROM ${s}.inventory_items WHERE id = $1`,
      [entityId],
    );
    if (!row) throw new OwnerHrTrashError("inventory_item_not_found", 404, "الصنف المخزني غير موجود.");
    entityLabel = row.name;
    status = row.is_active ? "active" : "inactive";
    alt = row.is_active ? "archive_deactivate" : "protected_immutable";
  } else if (entityKind === "service") {
    const { rows: [row] } = await client.query<{ name: string; is_active: boolean }>(
      `SELECT name, is_active FROM ${s}.services WHERE id = $1`,
      [entityId],
    );
    if (!row) throw new OwnerHrTrashError("service_not_found", 404, "الخدمة غير موجودة.");
    entityLabel = row.name;
    status = row.is_active ? "active" : "inactive";
    alt = row.is_active ? "archive_deactivate" : "protected_immutable";
  } else if (entityKind === "appointment_service") {
    const { rows: [row] } = await client.query<{ name: string; is_active: boolean }>(
      `SELECT name, is_active FROM ${s}.appointment_services WHERE id = $1`,
      [entityId],
    );
    if (!row) throw new OwnerHrTrashError("appointment_service_not_found", 404, "نوع الموعد غير موجود.");
    entityLabel = row.name;
    status = row.is_active ? "active" : "inactive";
    alt = row.is_active ? "archive_deactivate" : "protected_immutable";
  } else if (entityKind === "expense_category") {
    const { rows: [row] } = await client.query<{ label_ar: string; is_active: boolean; is_system: boolean }>(
      `SELECT label_ar, is_active, is_system FROM ${s}.expense_categories WHERE id = $1`,
      [entityId],
    );
    if (!row) throw new OwnerHrTrashError("expense_category_not_found", 404, "تصنيف المصروفات غير موجود.");
    entityLabel = row.label_ar;
    status = row.is_active ? "active" : "inactive";
    alt = row.is_active && !row.is_system ? "archive_deactivate" : "protected_immutable";
  } else if (entityKind === "insurance_company") {
    const { rows: [row] } = await client.query<{ name: string; is_active: boolean }>(
      `SELECT name, is_active FROM ${s}.insurance_companies WHERE id = $1`,
      [entityId],
    );
    if (!row) throw new OwnerHrTrashError("insurance_company_not_found", 404, "شركة التأمين غير موجودة.");
    entityLabel = row.name;
    status = row.is_active ? "active" : "inactive";
    alt = row.is_active ? "archive_deactivate" : "protected_immutable";
  } else if (entityKind === "ai_provider") {
    const { rows: [row] } = await client.query<{ name: string; enabled: boolean }>(
      `SELECT name, enabled FROM ${s}.ai_providers WHERE id = $1`,
      [entityId],
    );
    if (!row) throw new OwnerHrTrashError("ai_provider_not_found", 404, "مزود الذكاء الاصطناعي غير موجود.");
    entityLabel = row.name;
    status = row.enabled ? "enabled" : "disabled";
    alt = "archive_deactivate";
  } else if (entityKind === "display_announcement") {
    const { rows: [row] } = await client.query<{ title: string; is_active: boolean }>(
      `SELECT title, is_active FROM ${s}.display_announcements WHERE id = $1`,
      [entityId],
    );
    if (!row) throw new OwnerHrTrashError("display_announcement_not_found", 404, "إعلان الشاشة غير موجود.");
    entityLabel = row.title;
    status = row.is_active ? "active" : "inactive";
    alt = "archive_deactivate";
  } else if (entityKind === "hr_work_schedule") {
    const { rows: [row] } = await client.query<{ schedule_type: string; is_active: boolean }>(
      `SELECT schedule_type, is_active FROM ${s}.hr_work_schedules WHERE id = $1`,
      [entityId],
    );
    if (!row) throw new OwnerHrTrashError("hr_schedule_not_found", 404, "جدول الدوام غير موجود.");
    entityLabel = `جدول ${row.schedule_type} #${entityId}`;
    status = row.is_active ? "active" : "inactive";
    alt = row.is_active ? "archive_deactivate" : "protected_immutable";
  } else if (entityKind === "hr_task") {
    const { rows: [row] } = await client.query<{ title: string; status: string }>(
      `SELECT title, status FROM ${s}.hr_tasks WHERE id = $1`,
      [entityId],
    );
    if (!row) throw new OwnerHrTrashError("hr_task_not_found", 404, "المهمة غير موجودة.");
    entityLabel = row.title;
    status = row.status;
    alt = row.status === "cancelled" || row.status === "completed" ? "protected_immutable" : "cancel_status";
  } else if (entityKind === "lab_service") {
    const { rows: [row] } = await client.query<{ name: string; is_active: boolean }>(
      `SELECT name, is_active FROM ${s}.lab_services WHERE id = $1`,
      [entityId],
    );
    if (!row) throw new OwnerHrTrashError("lab_service_not_found", 404, "خدمة المختبر غير موجودة.");
    entityLabel = row.name;
    status = row.is_active ? "active" : "inactive";
    alt = row.is_active ? "archive_deactivate" : "protected_immutable";
  }

  blockers.push({
    code: `${entityKind}_not_trash_eligible`,
    message: spec.policySummaryAr,
  });

  return buildPreview({
    entityKind,
    entityId,
    entityLabel,
    eligible: false,
    recommendedAlternative: alt,
    actionLabelAr: spec.defaultActionLabelAr,
    willDisappearSummaryAr:
      alt === "archive_deactivate"
        ? "يُوقف السجل أو يُؤرشف عبر مساره الرسمي فيبقى مرجعيًا فقط ولا يظهر للاختيار الجديد."
        : "يبقى السجل محفوظًا في قاعدة البيانات ولا يدخل سلة المحذوفات.",
    willRemainSummaryAr: "تبقى كافة القيود التاريخية والفواتير والتقارير وسجل التدقيق متسقة تمامًا.",
    impactSnapshot: {
      staffId: null,
      staffName: null,
      contractNumber: null,
      status,
      linkedUserId: null,
      linkedPartyId: null,
      childDraftContractIds: [],
    },
    blockers,
    digestState: { entityKind, entityId, status },
  });
}
