import { clinicTodayYmd } from "@/lib/clinicZone";
import "server-only";
import {
  runCanonicalReadSnapshot,
  type CanonicalSnapshotQuery,
  type CanonicalSnapshotScope,
} from "./canonical-read-snapshot";
import type { VerifiedDurableSession } from "./staff-durable-session";
import {
  CLINIC_TIME_ZONE,
  commissionDetailReportWith,
  commissionReport,
  familyMemberBalancesInSnapshot,
  familyMembersInDoctorScopeWith,
  getAppointmentWith,
  getCephReferenceSetWith,
  getDocumentForDownloadWith,
  getExpenseWith,
  getPartyWith,
  getPatientFamilyRecordWith,
  getPatientWith,
  getPlanWith,
  getPrescriptionWith,
  getReferralWith,
  getSettingsWith,
  getShiftWith,
  listPatientAppointmentsWith,
  listPatientPlansWith,
  listPatientVisitsWith,
  patientAppointmentsFrom,
  patientChartWith,
  patientInDoctorScopeWith,
  patientLedgerInSnapshot,
  patientPlanCurrencies,
  printCountWith,
  shiftDrawerBreakdown,
  visitWalkout,
  type DbClient,
} from "./db";
import {
  getContractByIdWith,
  listContractAddendaWith,
} from "./hr-contracts-attendance";
import {
  getPayrollRunByIdWith,
  listPayrollItemsWith,
} from "./hr-payroll";
import {
  listStaffWith,
  staffIdForUser,
  taskToView,
  type HrDepartment,
  type HrTaskRow,
  type HrWorkStatus,
  type TaskStatus,
} from "./hr";
import { listPatientEndoWith } from "./endodontics-db";
import { readSavedRepaymentAgreementWith } from "./debt-repayment-agreement-db";
import { readCephStudyWith } from "./canonical-ceph-reads";
import { compareCephPairWith } from "./canonical-ceph-pair-reads";
import { familyRoleLabel, familyTotals } from "./patient-families";
import type { FamilyView, FamilyViewMember } from "./family-view";
import type { Currency } from "./money";

const PRINT_MAX_BYTES = 4 * 1024 * 1024;
const COMMISSION_BALANCE_EPOCH = "1970-01-01";

async function assertPatientInScope(
  q: CanonicalSnapshotQuery,
  scope: CanonicalSnapshotScope,
  patientId: number,
): Promise<boolean> {
  if (scope.patientScope.kind === "all") return true;
  if (scope.patientScope.kind === "own") {
    return patientInDoctorScopeWith(q, scope.patientScope.clinicianPartyId, patientId);
  }
  return false;
}

/** 1. عقد العمل الرسمي — يشترط `hr.staff.manage`، ويحجب الأجور بلا `hr.payroll.manage`. */
export async function readCanonicalHrContractPrint(
  session: VerifiedDurableSession,
  id: string,
) {
  return runCanonicalReadSnapshot(
    session,
    "hr.staff.manage",
    async (q, scope) => {
      const contractId = Number(id);
      if (!Number.isSafeInteger(contractId) || contractId <= 0) return null;
      const includePayAmounts = scope.isProtectedOwner() || scope.granted("hr.payroll.manage");
      const contract = await getContractByIdWith(q, contractId, includePayAmounts);
      if (!contract) return null;
      const [addenda, settings] = await Promise.all([
        listContractAddendaWith(q, contractId, includePayAmounts),
        getSettingsWith(q),
      ]);
      return { contract, addenda, settings, includePayAmounts };
    },
    { errorPrefix: "PRINT_HR_CONTRACT", maxBytes: PRINT_MAX_BYTES },
  );
}

/** 2. كشف مسير الرواتب — يشترط `hr.payroll.manage`. */
export async function readCanonicalHrPayrollPrint(
  session: VerifiedDurableSession,
  id: string,
) {
  return runCanonicalReadSnapshot(
    session,
    "hr.payroll.manage",
    async (q) => {
      const runId = Number(id);
      if (!Number.isSafeInteger(runId) || runId <= 0) return null;
      const run = await getPayrollRunByIdWith(q, id);
      if (!run) return null;
      const [items, settings] = await Promise.all([
        listPayrollItemsWith(q, id),
        getSettingsWith(q),
      ]);
      return { run, items, settings };
    },
    { errorPrefix: "PRINT_HR_PAYROLL", maxBytes: PRINT_MAX_BYTES },
  );
}

/** 3. كشف الطاقم — يشترط `hr.staff.manage`، ولا يظهر شروط الأجر إلا مع `hr.payroll.manage`. */
export async function readCanonicalHrStaffPrint(
  session: VerifiedDurableSession,
  filters: { department: HrDepartment | null; status: HrWorkStatus | null },
) {
  return runCanonicalReadSnapshot(
    session,
    "hr.staff.manage",
    async (q, scope) => {
      const includePayTerms = scope.isProtectedOwner() || scope.granted("hr.payroll.manage");
      const [staff, settings, todayRow] = await Promise.all([
        listStaffWith(q, {
          department: filters.department,
          status: filters.status,
          includePayTerms,
        }),
        getSettingsWith(q),
        q.query<{ day: string }>(
          `SELECT (CURRENT_TIMESTAMP AT TIME ZONE '${CLINIC_TIME_ZONE}')::date::text AS day`,
        ),
      ]);
      const reportAsOf =
        staff[0]?.currentPay?.asOf ?? todayRow.rows[0]?.day ?? clinicTodayYmd();
      return { staff, settings, includePayTerms, reportAsOf };
    },
    { errorPrefix: "PRINT_HR_STAFF", maxBytes: PRINT_MAX_BYTES },
  );
}

/** 4. كشف المهام — يشترط `tasks.use` مع نفس قواعد خصوصية المهام الخاصة. */
export async function readCanonicalHrTasksPrint(
  session: VerifiedDurableSession,
  filters: { status: TaskStatus | null; overdueOnly: boolean; requestedScope: "mine" | "team" | null },
) {
  return runCanonicalReadSnapshot(
    session,
    "tasks.use",
    async (q, scope) => {
      const viewerStaffId = await staffIdForUser(scope.userId, q);
      const oversight = scope.isProtectedOwner() || scope.granted("hr.directory.view");
      const effectiveScope: "mine" | "team" =
        filters.requestedScope === "mine" ? "mine" : oversight ? "team" : "mine";

      const params: unknown[] = [scope.userId];
      const visibility: string[] = [`(t.is_private AND t.owner_user_id = $1)`];
      if (oversight) {
        visibility.push(`(NOT t.is_private)`);
      } else {
        visibility.push(`(NOT t.is_private AND t.owner_user_id = $1)`);
      }
      if (viewerStaffId !== null) {
        params.push(viewerStaffId);
        visibility.push(`(NOT t.is_private AND t.assignee_staff_id = $${params.length})`);
      }

      const conditions: string[] = [`(${visibility.join(" OR ")})`];
      if (effectiveScope === "mine") {
        const mine = [`t.owner_user_id = $1`];
        if (viewerStaffId !== null) mine.push(`t.assignee_staff_id = $${params.length}`);
        conditions.push(`(${mine.join(" OR ")})`);
      }
      if (filters.status) {
        params.push(filters.status);
        conditions.push(`t.status = $${params.length}`);
      }
      if (filters.overdueOnly) {
        conditions.push(
          `t.due_at IS NOT NULL AND t.due_at < NOW() AND t.status IN ('planned','in_progress','blocked')`,
        );
      }

      const where = `WHERE ${conditions.join(" AND ")}`;
      const [rows, countResult, settings] = await Promise.all([
        q.query(`SELECT t.* FROM hr_tasks t ${where} ORDER BY t.updated_at DESC LIMIT 300`, params),
        q.query(
          `SELECT t.status, COUNT(*)::int AS n,
             COUNT(*) FILTER (WHERE t.due_at IS NOT NULL AND t.due_at < NOW()
               AND t.status IN ('planned','in_progress','blocked'))::int AS overdue
           FROM hr_tasks t ${where} GROUP BY t.status`,
          params,
        ),
        getSettingsWith(q),
      ]);
      const counts: Record<TaskStatus, number> = { planned: 0, in_progress: 0, blocked: 0, completed: 0, cancelled: 0 };
      let overdueCount = 0;
      for (const row of countResult.rows) {
        const st = String(row.status) as TaskStatus;
        if (st in counts) counts[st] = Number(row.n);
        overdueCount += Number(row.overdue);
      }
      const nowMs = Date.now();
      return {
        scope: effectiveScope,
        tasks: rows.rows.map((r) => taskToView(r as unknown as HrTaskRow, nowMs)),
        counts,
        overdueCount,
        settings,
      };
    },
    { errorPrefix: "PRINT_HR_TASKS", maxBytes: PRINT_MAX_BYTES },
  );
}

/** 5. كشف عمولات الطبيب — `read:finance.commissions` (`view-all` أو الطبيب نفسه). */
export async function readCanonicalCommissionStatementPrint(
  session: VerifiedDurableSession,
  input: {
    doctorId: number;
    from: string;
    to: string;
    currency: Currency | null;
    specialty: string | null;
  },
) {
  return runCanonicalReadSnapshot(
    session,
    "read:finance.commissions",
    async (q, scope) => {
      const viewAll = scope.isProtectedOwner() || scope.granted("finance.commissions.view-all");
      if (!viewAll && scope.clinicianPartyId !== input.doctorId) return null;
      const doctor = await getPartyWith(q, input.doctorId);
      if (!doctor || doctor.kind !== "doctor") return null;
      const [report, cumulativeRows, settings] = await Promise.all([
        commissionDetailReportWith(q as DbClient, input.from, input.to, {
          doctorId: input.doctorId,
          currency: input.currency,
          category: input.specialty,
        }),
        input.specialty === null && input.from !== COMMISSION_BALANCE_EPOCH
          ? commissionReport(COMMISSION_BALANCE_EPOCH, input.to, undefined, q as DbClient)
          : Promise.resolve(null),
        getSettingsWith(q),
      ]);
      return { doctor, report, cumulativeRows, settings, actorUsername: scope.username };
    },
    { errorPrefix: "PRINT_COMMISSION_STATEMENT", maxBytes: PRINT_MAX_BYTES },
  );
}

/** 6. سند الصرف — يشترط `finance.expenses.view`. */
export async function readCanonicalVoucherPrint(
  session: VerifiedDurableSession,
  id: number,
) {
  return runCanonicalReadSnapshot(
    session,
    "finance.expenses.view",
    async (q) => {
      const [expense, settings, printed] = await Promise.all([
        getExpenseWith(q, id),
        getSettingsWith(q),
        printCountWith(q, "voucher", id),
      ]);
      if (!expense) return null;
      return { expense, settings, printed };
    },
    { errorPrefix: "PRINT_VOUCHER", maxBytes: PRINT_MAX_BYTES },
  );
}

/** 7. تقرير إقفال الوردية (Z) — يشترط `finance.shifts.view`. */
export async function readCanonicalShiftPrint(
  session: VerifiedDurableSession,
  id: number,
) {
  return runCanonicalReadSnapshot(
    session,
    "finance.shifts.view",
    async (q) => {
      const [shift, settings] = await Promise.all([
        getShiftWith(q, id),
        getSettingsWith(q),
      ]);
      if (!shift) return null;
      const drawer = await shiftDrawerBreakdown(shift, q);
      return { shift, drawer, settings };
    },
    { errorPrefix: "PRINT_SHIFT", maxBytes: PRINT_MAX_BYTES },
  );
}

/** 8. ملخص مغادرة الزيارة — `read:visits.money` + نطاق الزيارة/المريض + حجب المدفوعات والرصيد حسب الصلاحية. */
export async function readCanonicalWalkoutPrint(
  session: VerifiedDurableSession,
  visitId: number,
) {
  return runCanonicalReadSnapshot(
    session,
    "read:visits.money",
    async (q, scope) => {
      if (scope.patientScope.kind === "none") return null;
      const { rows: [visitRow] } = await q.query<{ patient_id: number | null; doctor_id: number | null }>(
        "SELECT patient_id, doctor_id FROM visits WHERE id = $1",
        [visitId],
      );
      if (!visitRow) return null;
      if (scope.patientScope.kind === "own") {
        const isVisitDoctor = visitRow.doctor_id === scope.patientScope.clinicianPartyId;
        const inPatientScope =
          visitRow.patient_id !== null &&
          (await patientInDoctorScopeWith(q, scope.patientScope.clinicianPartyId, visitRow.patient_id));
        if (!isVisitDoctor && !inPatientScope) return null;
      }
      const [rawWalkout, settings] = await Promise.all([
        visitWalkout(visitId, q as DbClient),
        getSettingsWith(q),
      ]);
      if (!rawWalkout) return null;
      const canSeePayments = scope.isProtectedOwner() || scope.granted("finance.payments.view");
      const canSeeLedger = scope.isProtectedOwner() || scope.granted("finance.patient-ledger.view");
      const walkout = {
        ...rawWalkout,
        payments: canSeePayments ? rawWalkout.payments : [],
        balances: canSeeLedger ? rawWalkout.balances : [],
        checkout: {
          ...rawWalkout.checkout,
          previous: canSeeLedger ? rawWalkout.checkout.previous : {},
          current: canSeeLedger ? rawWalkout.checkout.current : {},
          invoicePaidMinor: canSeePayments ? rawWalkout.checkout.invoicePaidMinor : 0,
          paymentsToday: canSeePayments ? rawWalkout.checkout.paymentsToday : [],
          openingPaidToday: canSeePayments ? rawWalkout.checkout.openingPaidToday : [],
        },
      };
      return { walkout, settings, canSeePayments, canSeeLedger };
    },
    { errorPrefix: "PRINT_WALKOUT", maxBytes: PRINT_MAX_BYTES },
  );
}

/** 9. كشف حساب العائلة — `read:families.record` + `finance.patient-ledger.view` + نطاق المرضى. */
export async function readCanonicalFamilyStatementPrint(
  session: VerifiedDurableSession,
  familyId: number,
  today: string,
) {
  return runCanonicalReadSnapshot(
    session,
    "read:families.record",
    async (q, scope) => {
      const canSeeMoney = scope.isProtectedOwner() || scope.granted("finance.patient-ledger.view");
      if (!canSeeMoney || scope.patientScope.kind === "none") return null;
      const record = await getPatientFamilyRecordWith(q, familyId);
      if (!record) return null;
      const inside =
        scope.patientScope.kind === "all"
          ? null
          : await familyMembersInDoctorScopeWith(q, record.id, scope.patientScope.clinicianPartyId);
      const shown = inside ? record.members.filter((m) => inside.has(m.id)) : record.members;
      if (inside && shown.length === 0) return null;
      const balances = shown.length
        ? await familyMemberBalancesInSnapshot(shown.map((m) => m.id), q as DbClient)
        : new Map();
      const members: FamilyViewMember[] = shown.map((member: (typeof shown)[number]) => ({
        id: member.id,
        patientNumber: member.patientNumber,
        fullName: member.fullName,
        phone: member.phone,
        role: member.role,
        roleLabel: familyRoleLabel(member.role),
        balances: balances.get(member.id) ?? [],
      }));
      const guarantor = record.guarantor;
      const hidden =
        guarantor.kind === "patient" &&
        guarantor.patientId !== null &&
        scope.patientScope.kind === "own" &&
        !(await patientInDoctorScopeWith(q, scope.patientScope.clinicianPartyId, guarantor.patientId));
      const family: FamilyView = {
        id: record.id,
        name: record.name,
        note: record.note,
        guarantor: {
          kind: guarantor.kind,
          patientId: hidden ? null : guarantor.patientId,
          patientNumber: hidden ? null : guarantor.patientNumber,
          name: hidden ? null : guarantor.name,
          phone: hidden ? null : guarantor.phone,
          hidden,
        },
        members,
        canSeeMoney: true,
        totals: familyTotals(members.map((m) => ({ balances: m.balances ?? [] }))),
        canEdit: scope.isProtectedOwner() || scope.granted("patients.edit"),
      };
      const [settings, memberPlans] = await Promise.all([
        getSettingsWith(q),
        Promise.all(
          family.members.map(async (member) => ({
            member,
            plans: await listPatientPlansWith(q, member.id, today),
          })),
        ),
      ]);
      return { family, settings, memberPlans };
    },
    { errorPrefix: "PRINT_FAMILY_STATEMENT", maxBytes: PRINT_MAX_BYTES },
  );
}

/** 10. اتفاقية خطة العلاج / جدولة السداد — `read:plans.list` + صلاحية مالية + نطاق المريض. */
export async function readCanonicalPlanPrint(
  session: VerifiedDurableSession,
  id: number,
  today: string,
) {
  return runCanonicalReadSnapshot(
    session,
    "read:plans.list",
    async (q, scope) => {
      const canSeeMoney =
        scope.isProtectedOwner() ||
        scope.granted("finance.patient-ledger.view") ||
        scope.granted("finance.agreements.manage") ||
        scope.granted("finance.invoices.view");
      if (!canSeeMoney) return null;
      const [plan, settings] = await Promise.all([
        getPlanWith(q, id, today),
        getSettingsWith(q),
      ]);
      if (!plan) return null;
      if (!(await assertPatientInScope(q, scope, plan.patientId))) return null;
      return { plan, settings };
    },
    { errorPrefix: "PRINT_PLAN", maxBytes: PRINT_MAX_BYTES },
  );
}

export async function readCanonicalDebtRepaymentPrint(
  session: VerifiedDurableSession,
  arrangementId: number,
  version: number,
  today: string,
) {
  return runCanonicalReadSnapshot(
    session,
    "read:plans.list",
    async (q, scope) => {
      const canSeeMoney =
        scope.isProtectedOwner() ||
        scope.granted("finance.patient-ledger.view") ||
        scope.granted("finance.agreements.manage") ||
        scope.granted("finance.invoices.view");
      if (!canSeeMoney) return null;
      const agreement = await readSavedRepaymentAgreementWith(q as DbClient, arrangementId, version, today);
      if (!agreement) return null;
      if (!(await assertPatientInScope(q, scope, agreement.source.patient_id))) return null;
      return agreement;
    },
    { errorPrefix: "PRINT_DEBT_REPAYMENT", maxBytes: PRINT_MAX_BYTES },
  );
}

/** 11. الوصفة الطبية — `read:prescriptions.patient` + نطاق المريض. */
export async function readCanonicalPrescriptionPrint(
  session: VerifiedDurableSession,
  patientId: number,
  prescriptionId: number,
) {
  return runCanonicalReadSnapshot(
    session,
    "read:prescriptions.patient",
    async (q, scope) => {
      if (!(await assertPatientInScope(q, scope, patientId))) return null;
      const stored = await getPrescriptionWith(q, prescriptionId);
      if (!stored || stored.id !== prescriptionId || stored.patientId !== patientId) return null;
      const [patient, settings] = await Promise.all([
        getPatientWith(q, patientId),
        getSettingsWith(q),
      ]);
      if (!patient || patient.id !== patientId) return null;
      return { stored, patient, settings };
    },
    { errorPrefix: "PRINT_PRESCRIPTION", maxBytes: PRINT_MAX_BYTES },
  );
}

/** 12. خطاب الإحالة — `read:patients.clinical` + نطاق المريض. */
export async function readCanonicalReferralPrint(
  session: VerifiedDurableSession,
  referralId: number,
) {
  return runCanonicalReadSnapshot(
    session,
    "read:patients.clinical",
    async (q, scope) => {
      const referral = await getReferralWith(q, referralId);
      if (!referral) return null;
      if (!(await assertPatientInScope(q, scope, referral.patientId))) return null;
      const [patient, settings] = await Promise.all([
        getPatientWith(q, referral.patientId),
        getSettingsWith(q),
      ]);
      if (!patient) return null;
      return { referral, patient, settings };
    },
    { errorPrefix: "PRINT_REFERRAL", maxBytes: PRINT_MAX_BYTES },
  );
}

/** 13. إقرار الموافقة الطبية — `read:patients.clinical` (+ `clinical.xrays.view` للمحفوظ). */
export async function readCanonicalConsentPrint(
  session: VerifiedDurableSession,
  patientId: number,
  docId: number | null,
) {
  return runCanonicalReadSnapshot(
    session,
    "read:patients.clinical",
    async (q, scope) => {
      if (!(await assertPatientInScope(q, scope, patientId))) return null;
      const [patient, settings] = await Promise.all([
        getPatientWith(q, patientId),
        getSettingsWith(q),
      ]);
      if (!patient) return null;
      const canViewStored = scope.isProtectedOwner() || scope.granted("clinical.xrays.view");
      const docRecord =
        docId !== null && canViewStored ? await getDocumentForDownloadWith(q, docId) : null;
      return { patient, settings, canViewStored, docRecord };
    },
    { errorPrefix: "PRINT_CONSENT", maxBytes: PRINT_MAX_BYTES },
  );
}

/** 14. الملف الشامل للمريض — `read:patients.clinical` (والمال مع `finance.patient-ledger.view` فقط). */
export async function readCanonicalDossierPrint(
  session: VerifiedDurableSession,
  patientId: number,
) {
  return runCanonicalReadSnapshot(
    session,
    "read:patients.clinical",
    async (q, scope) => {
      if (!(await assertPatientInScope(q, scope, patientId))) return null;
      const patient = await getPatientWith(q, patientId);
      if (!patient) return null;
      const apptDoctorId =
        scope.appointmentScope.kind === "own" ? scope.appointmentScope.clinicianPartyId : null;
      const showFinance = scope.isProtectedOwner() || scope.granted("finance.patient-ledger.view");
      const [visits, appointments, chartData, ledgerData, planCurrencies, settings, endoTreatments] =
        await Promise.all([
          listPatientVisitsWith(q, patientId, 50),
          scope.appointmentScope.kind === "none"
            ? Promise.resolve([])
            : listPatientAppointmentsWith(q, patientId, apptDoctorId, 50),
          patientChartWith(q, patientId).catch(() => null),
          showFinance ? patientLedgerInSnapshot(patientId, q as DbClient).catch(() => null) : Promise.resolve(null),
          showFinance ? patientPlanCurrencies(patientId, q as DbClient).catch(() => null) : Promise.resolve(null),
          getSettingsWith(q),
          listPatientEndoWith(q, patientId).catch(() => []),
        ]);
      return {
        patientData: { patient, visits, appointments },
        chartData,
        ledgerData,
        planCurrencies,
        settings,
        endoTreatments,
        showFinance,
      };
    },
    { errorPrefix: "PRINT_DOSSIER", maxBytes: PRINT_MAX_BYTES },
  );
}

/** 15. بطاقة الموعد — `read:appointments.day` + نطاق المواعيد والمرضى. */
export async function readCanonicalAppointmentCardPrint(
  session: VerifiedDurableSession,
  appointmentId: number,
) {
  return runCanonicalReadSnapshot(
    session,
    "read:appointments.day",
    async (q, scope) => {
      const [appointment, settings] = await Promise.all([
        getAppointmentWith(q, appointmentId),
        getSettingsWith(q),
      ]);
      if (!appointment) return null;
      if (
        scope.appointmentScope.kind === "own" &&
        appointment.doctorId !== scope.appointmentScope.clinicianPartyId
      ) {
        return null;
      }
      if (scope.appointmentScope.kind === "none") return null;
      if (!(await assertPatientInScope(q, scope, appointment.patientId))) return null;
      const patient = await getPatientWith(q, appointment.patientId);
      return { appointment, patient, settings };
    },
    { errorPrefix: "PRINT_APPOINTMENT_CARD", maxBytes: PRINT_MAX_BYTES },
  );
}

/** 16. بطاقة المريض — `read:patients.record` + نطاق المريض والمواعيد. */
export async function readCanonicalPatientCardPrint(
  session: VerifiedDurableSession,
  patientId: number,
  today: string,
) {
  return runCanonicalReadSnapshot(
    session,
    "read:patients.record",
    async (q, scope) => {
      if (!(await assertPatientInScope(q, scope, patientId))) return null;
      const [patient, settings] = await Promise.all([
        getPatientWith(q, patientId),
        getSettingsWith(q),
      ]);
      if (!patient) return null;
      const apptScope = scope.appointmentScope;
      const showAppointments = apptScope.kind !== "none";
      const allUpcoming = showAppointments
        ? await patientAppointmentsFrom(patientId, today, q as DbClient)
        : [];
      const appointments =
        apptScope.kind === "own"
          ? allUpcoming.filter((a) => a.doctorId === apptScope.clinicianPartyId)
          : allUpcoming;
      return { patient, appointments, settings, showAppointments };
    },
    { errorPrefix: "PRINT_PATIENT_CARD", maxBytes: PRINT_MAX_BYTES },
  );
}

/** 17. إرشادات ما بعد العلاج — `read:patients.record` + نطاق المريض. */
export async function readCanonicalPostOpPrint(
  session: VerifiedDurableSession,
  patientId: number,
) {
  return runCanonicalReadSnapshot(
    session,
    "read:patients.record",
    async (q, scope) => {
      if (!(await assertPatientInScope(q, scope, patientId))) return null;
      const [patient, settings] = await Promise.all([
        getPatientWith(q, patientId),
        getSettingsWith(q),
      ]);
      if (!patient) return null;
      return { patient, settings, actorUsername: scope.username };
    },
    { errorPrefix: "PRINT_POST_OP", maxBytes: PRINT_MAX_BYTES },
  );
}

/** 18. تقرير التحليل السيفالومتري — `read:ceph.study`. */
export async function readCanonicalCephStudyPrint(
  session: VerifiedDurableSession,
  studyId: number,
) {
  return runCanonicalReadSnapshot(
    session,
    "read:ceph.study",
    async (q, scope) => {
      const canonical = await readCephStudyWith(q, scope, studyId);
      const [patient, settings, refSet] = await Promise.all([
        getPatientWith(q, canonical.analysis.patientId),
        getSettingsWith(q),
        getCephReferenceSetWith(q, canonical.analysis.refSet),
      ]);
      return {
        study: {
          analysis: {
            id: canonical.analysis.id,
            patientId: canonical.analysis.patientId,
            documentId: null,
            orthoCaseId: null,
            phase: canonical.analysis.phase,
            status: canonical.analysis.status,
            xrayDate: canonical.analysis.xrayDate,
            device: canonical.analysis.device,
            refSet: canonical.analysis.refSet,
            note: canonical.analysis.note,
            mmPerPixel: canonical.analysis.mmPerPixel,
            calX1: canonical.analysis.calibration?.x1 ?? null,
            calY1: canonical.analysis.calibration?.y1 ?? null,
            calX2: canonical.analysis.calibration?.x2 ?? null,
            calY2: canonical.analysis.calibration?.y2 ?? null,
            calMm: canonical.analysis.calibration?.mm ?? null,
            createdBy: canonical.analysis.createdBy,
            createdAt: canonical.analysis.createdAt,
            completedBy: canonical.analysis.completedBy,
            completedAt: canonical.analysis.completedAt,
          },
          landmarks: canonical.landmarks,
          measurements: canonical.measurements,
          diagnosis: canonical.diagnosis
            ? {
                skeletal: canonical.diagnosis.skeletal,
                dental: canonical.diagnosis.dental,
                softTissue: canonical.diagnosis.softTissue,
                note: canonical.diagnosis.note,
                finalDx: canonical.diagnosis.finalDx,
                createdBy: canonical.diagnosis.createdBy,
                updatedAt: canonical.diagnosis.updatedAt,
              }
            : null,
        },
        patient,
        refSet,
        settings,
        actorUsername: scope.username,
      };
    },
    { errorPrefix: "PRINT_CEPH_STUDY", maxBytes: PRINT_MAX_BYTES },
  );
}

/** 19. مقارنة تحليلين سيفالومتريين — `read:ceph.compare`. */
export async function readCanonicalCephComparePrint(
  session: VerifiedDurableSession,
  firstId: number,
  secondId: number,
) {
  return runCanonicalReadSnapshot(
    session,
    "read:ceph.compare",
    async (q, scope) => {
      // يثبت صلاحية وقانونية الزوج والمريض في لقطة واحدة عبر المحرّك الموحّد
      const pair = await compareCephPairWith(q, scope, firstId, secondId);
      const [firstStudy, secondStudy, patient, settings] = await Promise.all([
        readCephStudyWith(q, scope, pair.before.id),
        readCephStudyWith(q, scope, pair.after.id),
        getPatientWith(q, pair.patientId),
        getSettingsWith(q),
      ]);
      const toComparable = (s: typeof firstStudy) => ({
        id: s.analysis.id,
        patientId: s.analysis.patientId,
        phase: s.analysis.phase,
        xrayDate: s.analysis.xrayDate,
        createdAt: s.analysis.createdAt,
        status: s.analysis.status,
        refSet: s.analysis.refSet,
        measurements: s.measurements.map((m) => ({
          code: m.code,
          name: m.code,
          value: m.value,
          unit: "",
          mean: null as number | null,
        })),
      });
      return {
        one: toComparable(firstStudy),
        two: toComparable(secondStudy),
        patient,
        settings,
      };
    },
    { errorPrefix: "PRINT_CEPH_COMPARE", maxBytes: PRINT_MAX_BYTES },
  );
}
