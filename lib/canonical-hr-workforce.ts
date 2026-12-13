import "server-only";
import { NextResponse } from "next/server";
import { CanonicalHrRefusal, canonicalHrFailure, canonicalHrRoute } from "./canonical-hr-http";
import { NO_STORE } from "./canonical-patient-http";
import { runCanonicalReadSnapshot } from "./canonical-read-snapshot";
import { resolveClinicZone } from "./clinicZone";
import { getPool } from "./db";
import {
  cleanDate,
  cleanJobTitle,
  cleanOptionalText,
  createStaffOn,
  getStaffDetailWith,
  isHrContractKind,
  isHrDepartment,
  isHrWorkStatus,
  listStaffDirectoryWith,
  listStaffWith,
  setStaffUserLinkOn,
  updateStaffOn,
  validatePayTermsInput,
  type CreateStaffInput,
  type HrContractKind,
  type UpdateStaffPatch,
} from "./hr";
import {
  adjustLeaveBalanceOn,
  createContractAddendumOn,
  createContractOn,
  createLeaveRequestOn,
  createWorkScheduleOn,
  decideAttendanceCorrectionOn,
  decideLeaveRequestOn,
  getContractByIdWith,
  getWorkScheduleByIdWith,
  leaveStaffOptionsWith,
  listAttendanceCorrectionsWith,
  listAttendanceRecordsWith,
  listContractAddendaWith,
  listContractsWith,
  listLeaveBalancesWith,
  listLeaveRequestsWith,
  listLeaveTypesWith,
  listWorkSchedulesWith,
  recordAttendancePunchOn,
  requestAttendanceCorrectionOn,
  transitionContractStatusOn,
  updateContractOn,
  updateWorkScheduleOn,
  type AttendancePunchInput,
  type CreateAddendumInput,
  type CreateContractInput,
  type CreateLeaveRequestInput,
  type CreateScheduleInput,
  type HrAttendanceStatus,
  type HrContractStatus,
  type HrContractTemplateKind,
  type HrLeaveRequestStatus,
  type HrScheduleType,
  type RequestCorrectionInput,
  type UpdateContractInput,
  type UpdateScheduleInput,
} from "./hr-contracts-attendance";
import { readHrIdentityPreviewWith } from "./hr-identity-read";
import { canonicalHrTemporalAuthority } from "./hr-temporal-authority";
import { readHrRecordedHistoryWith } from "./hr-temporal-read";
import { historyFail, parseHrHistoryCommand, type HrHistoryKind } from "./hr-temporal-request";
import { recordHrHistoryOn } from "./hr-temporal-write";
import { bodyErrorResponse, readJsonBody } from "./http-body";
import { clinicDateString } from "./schedule";
import { JSON_BODY_LIMIT_BYTES } from "./security-limits";
import {
  assertStaffOperation,
  staffOperationCapabilities,
  staffOperationIdentity,
  staffOperationIsProtectedOwner,
  withStaffOperation,
} from "./staff-operation-runtime";
import { selectRequestStaffEnvelope } from "./staff-session-admission";

const MAX_BYTES = 4 * 1024 * 1024;
const MAX_PG_INT = 2_147_483_647;
const PAYROLL_CAPABILITY_REQUIRED = "إدخال أو تعديل شروط الأجر والراتب والعقود المالية يتطلب صلاحية الرواتب وصرفها.";
const currentClinicYear = () => Number(clinicDateString(new Date(), resolveClinicZone(process.env.CLINIC_TIME_ZONE)).slice(0, 4));

function parsePositiveId(raw: unknown, message: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0 || n > MAX_PG_INT) {
    throw new CanonicalHrRefusal("invalid_id", 400, message);
  }
  return n;
}

/* ── 1) /api/hr/directory ────────────────────────────────────────────────── */

export async function canonicalHrDirectoryGet(): Promise<NextResponse | null> {
  return canonicalHrRoute(
    null,
    (handle) =>
      runCanonicalReadSnapshot(handle, "hr.directory.view", (q) => listStaffDirectoryWith(q), {
        errorPrefix: "CANONICAL_HR_DIRECTORY",
        maxBytes: MAX_BYTES,
      }),
    "تعذّر تحميل دليل الموظفين.",
  );
}

/* ── 2) /api/hr/staff & /api/hr/staff/[id] ───────────────────────────────── */

export async function canonicalHrStaffGet(request: Request): Promise<NextResponse | null> {
  return canonicalHrRoute(
    null,
    (handle) => {
      const url = new URL(request.url);
      const department = url.searchParams.get("department");
      const status = url.searchParams.get("status");
      const search = url.searchParams.get("q");
      return runCanonicalReadSnapshot(
        handle,
        "hr.staff.manage",
        (q, scope) =>
          listStaffWith(q, {
            department: department && isHrDepartment(department) ? department : null,
            status: status && ["active", "suspended", "ended"].includes(status) ? (status as "active" | "suspended" | "ended") : null,
            search: search ? search.slice(0, 120) : null,
            includePayTerms: scope.granted("hr.payroll.manage"),
          }),
        { errorPrefix: "CANONICAL_HR_STAFF_LIST", maxBytes: MAX_BYTES },
      );
    },
    "تعذّر تحميل الطاقم.",
  );
}

export async function canonicalHrStaffPost(request: Request): Promise<NextResponse | null> {
  return canonicalHrRoute(
    request,
    async (handle, source) => {
      const fullName = typeof source.fullName === "string" ? source.fullName.trim() : "";
      if (fullName.length < 2 || fullName.length > 120) {
        throw new CanonicalHrRefusal("invalid_name", 400, "اكتب اسم الموظف الكامل (من حرفين إلى 120).");
      }
      const jobTitle = source.jobTitle === undefined ? "" : cleanOptionalText(source.jobTitle, 80);
      if (jobTitle === undefined) throw new CanonicalHrRefusal("invalid_job_title", 400, "المسمى الوظيفي نصٌّ حتى 80 حرفًا.");
      if (!isHrDepartment(source.department)) throw new CanonicalHrRefusal("invalid_department", 400, "اختر قسم الموظف.");
      const department = source.department;
      const hireDate = source.hireDate === undefined ? null : cleanDate(source.hireDate);
      if (hireDate === undefined) throw new CanonicalHrRefusal("invalid_hire_date", 400, "تاريخ الالتحاق بصيغة YYYY-MM-DD.");
      const workStatus = isHrWorkStatus(source.workStatus) ? source.workStatus : "active";
      const endDate = source.endDate === undefined ? null : cleanDate(source.endDate);
      if (endDate === undefined) throw new CanonicalHrRefusal("invalid_end_date", 400, "تاريخ انتهاء الخدمة بصيغة YYYY-MM-DD.");
      if (endDate !== null && hireDate !== null && endDate < hireDate) {
        throw new CanonicalHrRefusal("end_before_hire", 400, "تاريخ انتهاء الخدمة لا يسبق تاريخ الالتحاق.");
      }
      const phone = source.phone === undefined ? null : cleanOptionalText(source.phone, 40);
      if (phone === undefined) throw new CanonicalHrRefusal("invalid_phone", 400, "الهاتف نصٌّ حتى 40 حرفًا.");
      const note = source.note === undefined ? null : cleanOptionalText(source.note, 2000);
      if (note === undefined) throw new CanonicalHrRefusal("invalid_note", 400, "الملاحظة نصٌّ حتى 2000 حرف.");

      return withStaffOperation(getPool(), handle, "hr.staff.manage", async (client, opHandle) => {
        const identity = await staffOperationIdentity(client, opHandle, "hr.staff.manage");
        const caps = await staffOperationCapabilities(client, opHandle, "hr.staff.manage", ["hr.payroll.manage"]);
        const canSeePayroll = caps.has("hr.payroll.manage");

        const payValidation = validatePayTermsInput(source);
        if (typeof payValidation === "string") throw new CanonicalHrRefusal("invalid_pay_terms", 400, payValidation);

        let contractKind: HrContractKind;
        let payTerms = null;

        if (!canSeePayroll) {
          const touchesMoney =
            payValidation !== null
            || (source.contractKind !== undefined && source.contractKind !== null && source.contractKind !== "commission");
          if (touchesMoney) {
            throw new CanonicalHrRefusal("payroll_capability_required", 403, PAYROLL_CAPABILITY_REQUIRED);
          }
          contractKind = "commission";
          payTerms = null;
        } else {
          if (source.contractKind !== "unspecified" && !isHrContractKind(source.contractKind)) {
            throw new CanonicalHrRefusal("invalid_contract_kind", 400, "اختر نوع التعاقد أو حدّد أن شروطه غير موثّقة.");
          }
          contractKind = source.contractKind;
          if (payValidation !== null) {
            if (contractKind === "commission") {
              throw new CanonicalHrRefusal("commission_with_salary", 400, "تعاقد «نسبة» بلا راتب: احذف مبلغ الراتب أو اختر راتبًا/راتبًا ونسبة.");
            }
            if (contractKind === "unspecified") {
              throw new CanonicalHrRefusal("unspecified_with_salary", 400, "شروط التعاقد غير الموثّقة لا تتضمن راتبًا.");
            }
            payTerms = payValidation;
          } else if (contractKind === "salary" || contractKind === "salary_commission") {
            throw new CanonicalHrRefusal("missing_salary_terms", 400, "لراتبٍ أو راتبٍ ونسبة: اكتب المبلغ وعملته ودوريته وتاريخ سريانه.");
          }
        }

        const input: CreateStaffInput = {
          fullName,
          jobTitle: jobTitle ?? "",
          department,
          hireDate: hireDate ?? null,
          workStatus,
          endDate,
          contractKind,
          payTerms,
          phone: phone ?? null,
          note: note ?? null,
        };
        return createStaffOn(client, input, identity, canSeePayroll);
      });
    },
    "تعذّر إنشاء ملف الموظف.",
    201,
  );
}

export async function canonicalHrStaffDetailGet(rawId: string): Promise<NextResponse | null> {
  return canonicalHrRoute(
    null,
    async (handle) => {
      const id = parsePositiveId(rawId, "رقم الملف غير صالح.");
      return runCanonicalReadSnapshot(
        handle,
        "hr.staff.manage",
        async (q, scope) => {
          const detail = await getStaffDetailWith(q, id, { includePayTerms: scope.granted("hr.payroll.manage") });
          if (!detail) throw new CanonicalHrRefusal("staff_not_found", 404, "ملف الموظف غير موجود.");
          return detail;
        },
        { errorPrefix: "CANONICAL_HR_STAFF_DETAIL", maxBytes: MAX_BYTES },
      );
    },
    "تعذّر تحميل الملف.",
  );
}

export async function canonicalHrStaffPatch(request: Request, rawId: string): Promise<NextResponse | null> {
  return canonicalHrRoute(
    request,
    async (handle, source) => {
      const id = parsePositiveId(rawId, "رقم الملف غير صالح.");

      if (source.action === "link_user" || source.action === "unlink_user") {
        const reason = typeof source.reason === "string" ? source.reason.trim().slice(0, 300) : "";
        if (!reason) throw new CanonicalHrRefusal("missing_reason", 400, "اكتب سبب الربط أو الفكّ — يُسجَّل في سجل الملف.");
        const targetUserId = source.action === "unlink_user"
          ? null
          : parsePositiveId(source.userId, "اختر حساب الدخول الموجود المطلوب ربطه.");

        return withStaffOperation(getPool(), handle, "hr.staff.manage", async (client, opHandle) => {
          const caps = await staffOperationCapabilities(client, opHandle, "hr.staff.manage", ["staff.profile.edit", "hr.payroll.manage"]);
          if (!caps.has("staff.profile.edit")) {
            throw new CanonicalHrRefusal("STAFF_OPERATION_CAPABILITY_DENIED", 403, "ربط أو فكّ حساب الدخول يتطلب صلاحية تعديل ملف الحساب.");
          }
          const identity = await staffOperationIdentity(client, opHandle, "hr.staff.manage");
          const result = await setStaffUserLinkOn(
            client,
            id,
            targetUserId,
            reason,
            identity,
            caps.has("hr.payroll.manage"),
            () => assertStaffOperation(client, opHandle, "hr.staff.manage"),
          );
          if (!result.ok) {
            throw new CanonicalHrRefusal("staff_link_refused", result.status as 400 | 404 | 409 | 503, result.error);
          }
          return result.staff;
        });
      }

      const patch: UpdateStaffPatch = {};
      if (source.fullName !== undefined) {
        const fullName = typeof source.fullName === "string" ? source.fullName.trim() : "";
        if (fullName.length < 2 || fullName.length > 120) throw new CanonicalHrRefusal("invalid_name", 400, "الاسم من حرفين إلى 120.");
        patch.fullName = fullName;
      }
      if (source.jobTitle !== undefined) {
        const jobTitle = cleanJobTitle(source.jobTitle);
        if (jobTitle === null) throw new CanonicalHrRefusal("invalid_job_title", 400, "المسمى الوظيفي نصٌّ حتى 80 حرفًا.");
        patch.jobTitle = jobTitle;
      }
      if (source.department !== undefined) {
        if (!isHrDepartment(source.department)) throw new CanonicalHrRefusal("invalid_department", 400, "اختر قسم الموظف.");
        patch.department = source.department;
      }
      if (source.workStatus !== undefined) {
        if (!isHrWorkStatus(source.workStatus)) throw new CanonicalHrRefusal("invalid_work_status", 400, "حالة العمل: على رأس العمل أو موقوف أو منتهٍ.");
        patch.workStatus = source.workStatus;
      }
      if (source.hireDate !== undefined) {
        const hireDate = cleanDate(source.hireDate);
        if (hireDate === undefined) throw new CanonicalHrRefusal("invalid_hire_date", 400, "تاريخ الالتحاق بصيغة YYYY-MM-DD.");
        patch.hireDate = hireDate;
      }
      if (source.endDate !== undefined) {
        const endDate = cleanDate(source.endDate);
        if (endDate === undefined) throw new CanonicalHrRefusal("invalid_end_date", 400, "تاريخ الانتهاء بصيغة YYYY-MM-DD.");
        patch.endDate = endDate;
      }
      if (source.contractKind !== undefined) {
        if (!isHrContractKind(source.contractKind)) throw new CanonicalHrRefusal("invalid_contract_kind", 400, "نوع التعاقد: نسبة أو راتب أو راتب ونسبة.");
        patch.contractKind = source.contractKind;
      }
      const payValidation = validatePayTermsInput(source);
      if (typeof payValidation === "string") throw new CanonicalHrRefusal("invalid_pay_terms", 400, payValidation);
      if (payValidation !== null) patch.payTerms = payValidation;
      if (source.phone !== undefined) {
        const phone = cleanOptionalText(source.phone, 40);
        if (phone === undefined) throw new CanonicalHrRefusal("invalid_phone", 400, "الهاتف نصٌّ حتى 40 حرفًا.");
        patch.phone = phone;
      }
      if (source.note !== undefined) {
        const note = cleanOptionalText(source.note, 2000);
        if (note === undefined) throw new CanonicalHrRefusal("invalid_note", 400, "الملاحظة نصٌّ حتى 2000 حرف.");
        patch.note = note;
      }
      if (typeof source.reason === "string" && source.reason.trim()) patch.reason = source.reason.trim().slice(0, 300);
      if (typeof source.expectedUpdatedAt === "string" && source.expectedUpdatedAt) patch.expectedUpdatedAt = source.expectedUpdatedAt;

      const touchesPay =
        patch.contractKind !== undefined
        || patch.payTerms !== undefined
        || source.salaryAmountMinor !== undefined
        || source.salaryCurrency !== undefined
        || source.salaryPeriod !== undefined
        || source.salaryEffectiveOn !== undefined;

      return withStaffOperation(getPool(), handle, "hr.staff.manage", async (client, opHandle) => {
        const caps = await staffOperationCapabilities(client, opHandle, "hr.staff.manage", ["hr.payroll.manage"]);
        const canSeePayroll = caps.has("hr.payroll.manage");
        if (touchesPay && !canSeePayroll) {
          throw new CanonicalHrRefusal("payroll_capability_required", 403, PAYROLL_CAPABILITY_REQUIRED);
        }
        const identity = await staffOperationIdentity(client, opHandle, "hr.staff.manage");
        const result = await updateStaffOn(
          client,
          id,
          patch,
          identity,
          canSeePayroll,
          () => assertStaffOperation(client, opHandle, "hr.staff.manage"),
        );
        if (!result.ok) {
          throw new CanonicalHrRefusal("staff_update_refused", result.status as 400 | 404 | 409, result.error);
        }
        return result.staff;
      });
    },
    "تعذّر تعديل الملف — راجع القيم (مثل تعاقد نسبةٍ مع مبلغ راتب).",
  );
}

/* ── 3) /api/hr/staff/[id]/history & /schedule-history ───────────────────── */

function parseHistorySubjectId(raw: string): number {
  if (!/^[1-9]\d*$/.test(raw)) historyFail("invalid_subject", "رقم الموظف غير صالح.", 400);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value > MAX_PG_INT) historyFail("invalid_subject", "رقم الموظف غير صالح.", 400);
  return value;
}

export async function canonicalHrStaffHistoryGet(
  request: Request,
  context: { params: Promise<{ id: string }> },
  kind: HrHistoryKind,
): Promise<NextResponse | null> {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ code: "unauthenticated", message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind !== "canonical") return null;

  try {
    const staffId = parseHistorySubjectId((await context.params).id);
    const params = new URL(request.url).searchParams;
    for (const key of params.keys()) {
      if (!["revision", "day"].includes(key)) historyFail("invalid_request", "معلمات قراءة السجل غير صالحة.", 400);
    }
    const rawRevision = params.get("revision");
    if (rawRevision !== null && !/^(0|[1-9]\d*)$/.test(rawRevision)) {
      historyFail("invalid_revision", "رقم المراجعة غير صالح.", 400);
    }
    const revision = rawRevision === null ? undefined : Number(rawRevision);
    if (revision !== undefined && !Number.isSafeInteger(revision)) {
      historyFail("invalid_revision", "رقم المراجعة غير صالح.", 400);
    }
    const day = params.get("day") ?? undefined;
    const data = await runCanonicalReadSnapshot(
      selected.handle,
      "hr.staff.manage",
      (q) => readHrRecordedHistoryWith(q, staffId, kind, { revision, day }),
      { errorPrefix: "CANONICAL_HR_HISTORY_READ", maxBytes: MAX_BYTES },
    );
    return NextResponse.json(data, { headers: NO_STORE });
  } catch (error) {
    return canonicalHrFailure(
      error,
      "تعذّر تأكيد النتيجة. احتفظ بمفتاح الطلب ومحتواه وأعد الطلب نفسه للتحقق.",
      500,
      "outcome_unconfirmed",
    );
  }
}

export async function canonicalHrStaffHistoryPost(
  request: Request,
  context: { params: Promise<{ id: string }> },
  kind: HrHistoryKind,
): Promise<NextResponse | null> {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ code: "unauthenticated", message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind !== "canonical") return null;

  let body: unknown;
  try {
    body = await readJsonBody(request, JSON_BODY_LIMIT_BYTES);
  } catch (error) {
    const bounded = bodyErrorResponse(error);
    if (bounded) {
      for (const [k, v] of Object.entries(NO_STORE)) bounded.headers.set(k, v);
      return bounded;
    }
    return NextResponse.json({ code: "invalid_json", message: "طلب غير صالح." }, { status: 400, headers: NO_STORE });
  }

  try {
    const staffId = parseHistorySubjectId((await context.params).id);
    const command = parseHrHistoryCommand(body, kind, staffId);
    const receipt = await withStaffOperation(getPool(), selected.handle, "hr.staff.manage", async (client, opHandle) => {
      const authority = canonicalHrTemporalAuthority(
        (c) => staffOperationIdentity(c, opHandle, "hr.staff.manage"),
        request.signal,
      );
      return recordHrHistoryOn(client, authority, command);
    });
    return NextResponse.json(receipt, { headers: NO_STORE });
  } catch (error) {
    return canonicalHrFailure(
      error,
      "تعذّر تأكيد النتيجة. احتفظ بمفتاح الطلب ومحتواه وأعد الطلب نفسه للتحقق.",
      500,
      "outcome_unconfirmed",
    );
  }
}

/* ── 4) /api/hr/identity-preview ─────────────────────────────────────────── */

export async function canonicalHrIdentityPreview(request?: Request): Promise<NextResponse | null> {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind !== "canonical") return null;

  try {
    const input = request ? await readJsonBody(request, Math.min(JSON_BODY_LIMIT_BYTES, 16_384)) : undefined;
    const preview = await runCanonicalReadSnapshot(
      selected.handle,
      "hr.staff.manage",
      (q) => readHrIdentityPreviewWith(q, input),
      { errorPrefix: "CANONICAL_HR_IDENTITY_PREVIEW", maxBytes: MAX_BYTES },
    );
    return NextResponse.json(preview, { headers: NO_STORE });
  } catch (error) {
    const bounded = bodyErrorResponse(error);
    if (bounded) return bounded;
    return canonicalHrFailure(error, "تعذّر قراءة مصادر الهوية. لم تُنفّذ أي تغييرات.", 503);
  }
}

/* ── 5) /api/hr/contracts & /api/hr/contracts/[id] ───────────────────────── */

export async function canonicalHrContractsGet(request: Request): Promise<NextResponse | null> {
  return canonicalHrRoute(
    null,
    (handle) => {
      const url = new URL(request.url);
      const staffIdStr = url.searchParams.get("staffId");
      const staffId = staffIdStr ? parseInt(staffIdStr, 10) : undefined;
      const status = (url.searchParams.get("status") as HrContractStatus) || undefined;
      const templateKind = ((url.searchParams.get("contractKind") || url.searchParams.get("templateKind")) as HrContractTemplateKind) || undefined;
      return runCanonicalReadSnapshot(
        handle,
        "hr.staff.manage",
        (q, scope) => listContractsWith(q, { staffId, status, templateKind }, scope.granted("hr.payroll.manage")),
        { errorPrefix: "CANONICAL_HR_CONTRACTS_LIST", maxBytes: MAX_BYTES },
      );
    },
    "تعذّر تحميل العقود.",
  );
}

export async function canonicalHrContractsPost(request: Request): Promise<NextResponse | null> {
  return canonicalHrRoute(
    request,
    async (handle, payload) => {
      if (!payload.staffId || !payload.title || !payload.startDate) {
        throw new CanonicalHrRefusal("missing_fields", 400, "يرجى تعبئة الحقول الإلزامية: الموظف، المسمى، وتاريخ البدء.");
      }
      const input: CreateContractInput = {
        staffId: Number(payload.staffId),
        templateKind: (payload.templateKind || payload.contractKind || "support_staff") as HrContractTemplateKind,
        title: String(payload.title),
        startDate: String(payload.startDate),
        endDate: (payload.endDate as string) || null,
        probationEndDate: (payload.probationEndDate as string) || null,
        noticePeriodDays: payload.noticePeriodDays ? Number(payload.noticePeriodDays) : 30,
        termsPayload: (payload.termsPayload as Record<string, unknown>) || {},
        compensationKind: (payload.compensationKind as "commission" | "salary" | "salary_commission") || "salary",
        baseSalaryMinor: payload.baseSalaryMinor != null && payload.baseSalaryMinor !== "" ? Number(payload.baseSalaryMinor) : null,
        salaryCurrency: (payload.salaryCurrency as string) || (payload.currency as string) || null,
        salaryPeriod: (payload.salaryPeriod as string) || null,
        commissionRatePercent: payload.commissionRatePercent != null && payload.commissionRatePercent !== "" ? Number(payload.commissionRatePercent) : null,
        doctorPartyId: payload.doctorPartyId ? Number(payload.doctorPartyId) : null,
        notes: (payload.notes as string) || null,
      };
      return withStaffOperation(getPool(), handle, "hr.staff.manage", async (client, opHandle) => {
        const caps = await staffOperationCapabilities(client, opHandle, "hr.staff.manage", ["hr.payroll.manage"]);
        if (!caps.has("hr.payroll.manage")) {
          throw new CanonicalHrRefusal("payroll_capability_required", 403, PAYROLL_CAPABILITY_REQUIRED);
        }
        const identity = await staffOperationIdentity(client, opHandle, "hr.staff.manage");
        return createContractOn(client, input, identity, true, () => assertStaffOperation(client, opHandle, "hr.staff.manage"));
      });
    },
    "تعذّر إنشاء العقد.",
    201,
    { fallbackStatus: 400 },
  );
}

export async function canonicalHrContractDetailGet(rawId: string): Promise<NextResponse | null> {
  return canonicalHrRoute(
    null,
    (handle) =>
      runCanonicalReadSnapshot(
        handle,
        "hr.staff.manage",
        async (q, scope) => {
          const canSeePayroll = scope.granted("hr.payroll.manage");
          const contract = await getContractByIdWith(q, rawId, canSeePayroll);
          if (!contract) throw new CanonicalHrRefusal("contract_not_found", 404, "العقد غير موجود.");
          const addenda = await listContractAddendaWith(q, rawId, canSeePayroll);
          return { contract, addenda };
        },
        { errorPrefix: "CANONICAL_HR_CONTRACT_DETAIL", maxBytes: MAX_BYTES },
      ),
    "تعذّر جلب العقد.",
  );
}

export async function canonicalHrContractPatch(request: Request, rawId: string): Promise<NextResponse | null> {
  return canonicalHrRoute(
    request,
    async (handle, payload) => {
      if (payload.action === "transition") {
        const status = payload.status as HrContractStatus | undefined;
        if (!status) throw new CanonicalHrRefusal("missing_status", 400, "يرجى تحديد الحالة الجديدة.");
        return withStaffOperation(getPool(), handle, "hr.staff.manage", async (client, opHandle) => {
          const caps = await staffOperationCapabilities(client, opHandle, "hr.staff.manage", ["hr.payroll.manage"]);
          const canSeePayroll = caps.has("hr.payroll.manage");
          if ((status === "approved" || status === "active") && !canSeePayroll) {
            throw new CanonicalHrRefusal("payroll_capability_required", 403, PAYROLL_CAPABILITY_REQUIRED);
          }
          const identity = await staffOperationIdentity(client, opHandle, "hr.staff.manage");
          return transitionContractStatusOn(
            client,
            rawId,
            status,
            typeof payload.reason === "string" && payload.reason ? payload.reason : "تحديث حالة العقد",
            identity,
            canSeePayroll,
            () => assertStaffOperation(client, opHandle, "hr.staff.manage"),
          );
        });
      }

      const input = payload as UpdateContractInput;
      const touchesCompensation =
        Object.prototype.hasOwnProperty.call(payload, "baseSalaryMinor")
        || Object.prototype.hasOwnProperty.call(payload, "salaryCurrency")
        || Object.prototype.hasOwnProperty.call(payload, "salaryPeriod")
        || Object.prototype.hasOwnProperty.call(payload, "commissionRatePercent")
        || (payload.termsPayload && typeof payload.termsPayload === "object" && ("allowances" in (payload.termsPayload as object) || "commissionNotes" in (payload.termsPayload as object)));

      return withStaffOperation(getPool(), handle, "hr.staff.manage", async (client, opHandle) => {
        const caps = await staffOperationCapabilities(client, opHandle, "hr.staff.manage", ["hr.payroll.manage"]);
        const canSeePayroll = caps.has("hr.payroll.manage");
        if (touchesCompensation && !canSeePayroll) {
          throw new CanonicalHrRefusal("payroll_capability_required", 403, PAYROLL_CAPABILITY_REQUIRED);
        }
        const identity = await staffOperationIdentity(client, opHandle, "hr.staff.manage");
        return updateContractOn(client, rawId, input, identity, canSeePayroll, () => assertStaffOperation(client, opHandle, "hr.staff.manage"));
      });
    },
    "تعذّر تحديث العقد.",
    200,
    { fallbackStatus: 400 },
  );
}

export async function canonicalHrContractAddendumPost(request: Request, rawId: string): Promise<NextResponse | null> {
  return canonicalHrRoute(
    request,
    async (handle, payload) => {
      if (!payload.title || (!payload.startDate && !payload.effectiveDate) || (!payload.addendumReason && !payload.reason)) {
        throw new CanonicalHrRefusal("missing_fields", 400, "يرجى تعبئة عنوان الملحق وتاريخ السريان وسبب التعديل.");
      }
      const touchesCompensation =
        payload.baseSalaryMinor !== undefined
        || payload.salaryCurrency !== undefined
        || payload.salaryPeriod !== undefined
        || payload.commissionRatePercent !== undefined
        || (payload.termsPayload && typeof payload.termsPayload === "object" && ("allowances" in (payload.termsPayload as object) || "commissionNotes" in (payload.termsPayload as object)));

      const input: CreateAddendumInput = {
        title: String(payload.title),
        startDate: String(payload.startDate || payload.effectiveDate),
        endDate: (payload.endDate as string) || null,
        addendumReason: String(payload.addendumReason || payload.reason || "تعديل بنود العقد"),
        termsPayload: (payload.termsPayload as Record<string, unknown>) || {},
        baseSalaryMinor: payload.baseSalaryMinor !== undefined ? Number(payload.baseSalaryMinor) : undefined,
        salaryCurrency: (payload.salaryCurrency as string) || undefined,
        salaryPeriod: (payload.salaryPeriod as string) || undefined,
        commissionRatePercent: payload.commissionRatePercent !== undefined ? Number(payload.commissionRatePercent) : undefined,
        notes: (payload.notes as string) || null,
      };

      return withStaffOperation(getPool(), handle, "hr.staff.manage", async (client, opHandle) => {
        const caps = await staffOperationCapabilities(client, opHandle, "hr.staff.manage", ["hr.payroll.manage"]);
        const canSeePayroll = caps.has("hr.payroll.manage");
        if (touchesCompensation && !canSeePayroll) {
          throw new CanonicalHrRefusal("payroll_capability_required", 403, PAYROLL_CAPABILITY_REQUIRED);
        }
        const identity = await staffOperationIdentity(client, opHandle, "hr.staff.manage");
        return createContractAddendumOn(client, rawId, input, identity, canSeePayroll, () => assertStaffOperation(client, opHandle, "hr.staff.manage"));
      });
    },
    "تعذّر إضافة الملحق.",
    201,
    { fallbackStatus: 400 },
  );
}

/* ── 6) /api/hr/schedules & /api/hr/schedules/[id] ───────────────────────── */

export async function canonicalHrSchedulesGet(request: Request): Promise<NextResponse | null> {
  return canonicalHrRoute(
    null,
    (handle) => {
      const url = new URL(request.url);
      const staffId = url.searchParams.get("staffId") || undefined;
      const isDefaultStr = url.searchParams.get("isDefault");
      const isDefault = isDefaultStr === "true" ? true : isDefaultStr === "false" ? false : undefined;
      return runCanonicalReadSnapshot(
        handle,
        "hr.directory.view",
        (q) => listWorkSchedulesWith(q, { staffId, isDefault }),
        { errorPrefix: "CANONICAL_HR_SCHEDULES_LIST", maxBytes: MAX_BYTES },
      );
    },
    "تعذّر تحميل جداول العمل.",
  );
}

export async function canonicalHrSchedulesPost(request: Request): Promise<NextResponse | null> {
  return canonicalHrRoute(
    request,
    async (handle, raw) => {
      if (!raw.name) throw new CanonicalHrRefusal("missing_name", 400, "يرجى تحديد مسمى الجدول.");
      const scheduleInput: CreateScheduleInput = {
        name: String(raw.name),
        staffId: raw.staffId != null && raw.staffId !== "" ? Number(raw.staffId) : null,
        department: (raw.department as string) || null,
        scheduleType: ((raw.scheduleType || raw.shiftPattern || "morning") as HrScheduleType),
        effectiveFrom: raw.effectiveFrom ? String(raw.effectiveFrom) : clinicDateString(new Date(), resolveClinicZone(process.env.CLINIC_TIME_ZONE)),
        effectiveTo: (raw.effectiveTo as string) || null,
        workingDays: Array.isArray(raw.workingDays) ? (raw.workingDays as number[]) : Array.isArray(raw.workDays) ? (raw.workDays as number[]) : [0, 1, 2, 3, 4, 6],
        shiftStartTime: raw.shiftStartTime ? String(raw.shiftStartTime) : "09:00",
        shiftEndTime: raw.shiftEndTime ? String(raw.shiftEndTime) : "17:00",
        secondShiftStart: (raw.secondShiftStart as string) || null,
        secondShiftEnd: (raw.secondShiftEnd as string) || null,
        gracePeriodMins: raw.gracePeriodMins !== undefined ? Number(raw.gracePeriodMins) : undefined,
        expectedDailyHours: raw.expectedDailyHours !== undefined ? Number(raw.expectedDailyHours) : undefined,
        crossesMidnight: Boolean(raw.crossesMidnight),
      };
      return withStaffOperation(getPool(), handle, "hr.schedules.manage", async (client, opHandle) => {
        const identity = await staffOperationIdentity(client, opHandle, "hr.schedules.manage");
        return createWorkScheduleOn(client, scheduleInput, identity, () => assertStaffOperation(client, opHandle, "hr.schedules.manage"));
      });
    },
    "تعذّر إنشاء جدول العمل.",
    201,
    { fallbackStatus: 400 },
  );
}

export async function canonicalHrScheduleDetailGet(rawId: string): Promise<NextResponse | null> {
  return canonicalHrRoute(
    null,
    (handle) =>
      runCanonicalReadSnapshot(
        handle,
        "hr.directory.view",
        async (q) => {
          const schedule = await getWorkScheduleByIdWith(q, rawId);
          if (!schedule) throw new CanonicalHrRefusal("schedule_not_found", 404, "الجدول غير موجود.");
          return schedule;
        },
        { errorPrefix: "CANONICAL_HR_SCHEDULE_DETAIL", maxBytes: MAX_BYTES },
      ),
    "تعذّر جلب جدول العمل.",
  );
}

export async function canonicalHrSchedulePatch(request: Request, rawId: string): Promise<NextResponse | null> {
  return canonicalHrRoute(
    request,
    (handle, payload) =>
      withStaffOperation(getPool(), handle, "hr.schedules.manage", async (client, opHandle) => {
        const identity = await staffOperationIdentity(client, opHandle, "hr.schedules.manage");
        return updateWorkScheduleOn(client, rawId, payload as UpdateScheduleInput, identity, () => assertStaffOperation(client, opHandle, "hr.schedules.manage"));
      }),
    "تعذّر تعديل جدول العمل.",
    200,
    { fallbackStatus: 400 },
  );
}

/* ── 7) /api/hr/attendance & /api/hr/attendance/corrections ──────────────── */

export async function canonicalHrAttendanceGet(request: Request): Promise<NextResponse | null> {
  return canonicalHrRoute(
    null,
    (handle) => {
      const url = new URL(request.url);
      const staffIdStr = url.searchParams.get("staffId");
      const staffId = staffIdStr ? parseInt(staffIdStr, 10) : undefined;
      const startDate = url.searchParams.get("startDate") || undefined;
      const endDate = url.searchParams.get("endDate") || undefined;
      const status = (url.searchParams.get("status") as HrAttendanceStatus) || undefined;
      return runCanonicalReadSnapshot(
        handle,
        "hr.attendance.record",
        (q) => listAttendanceRecordsWith(q, { staffId, startDate, endDate, status }),
        { errorPrefix: "CANONICAL_HR_ATTENDANCE_LIST", maxBytes: MAX_BYTES },
      );
    },
    "تعذّر تحميل سجلات الحضور.",
  );
}

export async function canonicalHrAttendancePost(request: Request): Promise<NextResponse | null> {
  return canonicalHrRoute(
    request,
    async (handle, payload) => {
      if (!payload.staffId || !payload.punchType) {
        throw new CanonicalHrRefusal("missing_fields", 400, "يرجى تحديد الموظف ونوع البصمة (دخول أو خروج).");
      }
      const input: AttendancePunchInput = {
        staffId: payload.staffId as number | string,
        punchType: payload.punchType as "check_in" | "check_out",
        punchTime: (payload.punchTime as string) || new Date().toISOString(),
        source: (payload.source as string) || "manual",
        note: (payload.note as string) || null,
        ipAddress: (payload.ipAddress as string) || null,
      };
      return withStaffOperation(getPool(), handle, "hr.attendance.record", async (client, opHandle) => {
        const identity = await staffOperationIdentity(client, opHandle, "hr.attendance.record");
        return recordAttendancePunchOn(client, input, identity, () => assertStaffOperation(client, opHandle, "hr.attendance.record"));
      });
    },
    "تعذّر تسجيل البصمة.",
    201,
    { fallbackStatus: 400 },
  );
}

export async function canonicalHrAttendanceCorrectionsGet(request: Request): Promise<NextResponse | null> {
  return canonicalHrRoute(
    null,
    (handle) => {
      const url = new URL(request.url);
      const staffId = url.searchParams.get("staffId") || undefined;
      const status = (url.searchParams.get("status") as "pending" | "approved" | "rejected") || undefined;
      return runCanonicalReadSnapshot(
        handle,
        "hr.attendance.correct",
        (q) => listAttendanceCorrectionsWith(q, { staffId, status }),
        { errorPrefix: "CANONICAL_HR_ATTENDANCE_CORRECTIONS", maxBytes: MAX_BYTES },
      );
    },
    "تعذّر تحميل طلبات التصحيح.",
  );
}

export async function canonicalHrAttendanceCorrectionsPost(request: Request): Promise<NextResponse | null> {
  return canonicalHrRoute(
    request,
    async (handle, payload) => {
      if (payload.action === "decide") {
        const id = payload.id as string | number | undefined;
        const decision = payload.decision as "approved" | "rejected" | undefined;
        const reason = typeof payload.reason === "string" ? payload.reason : null;
        if (!id || !decision) throw new CanonicalHrRefusal("missing_decision", 400, "يرجى تحديد الطلب والقرار.");
        const updated = await withStaffOperation(getPool(), handle, "hr.attendance.correct", async (client, opHandle) => {
          const identity = await staffOperationIdentity(client, opHandle, "hr.attendance.correct");
          return decideAttendanceCorrectionOn(client, id, decision, reason, identity, () => assertStaffOperation(client, opHandle, "hr.attendance.correct"));
        });
        return { __canonicalHttpStatus: 200, payload: updated };
      }
      const input = payload as unknown as RequestCorrectionInput;
      if (!input.attendanceRecordId || !input.reason) {
        throw new CanonicalHrRefusal("missing_fields", 400, "يرجى تحديد سجل الحضور وسبب التصحيح.");
      }
      const created = await withStaffOperation(getPool(), handle, "hr.attendance.correct", async (client, opHandle) => {
        const identity = await staffOperationIdentity(client, opHandle, "hr.attendance.correct");
        return requestAttendanceCorrectionOn(client, input, identity, () => assertStaffOperation(client, opHandle, "hr.attendance.correct"));
      });
      return { __canonicalHttpStatus: 201, payload: created };
    },
    "تعذّر معالجة تصحيح الحضور.",
    200,
    { fallbackStatus: 400 },
  );
}

/* ── 8) /api/hr/leaves, /api/hr/leaves/[id], /api/hr/leaves/balances ─────── */

export async function canonicalHrLeavesGet(request: Request): Promise<NextResponse | null> {
  return canonicalHrRoute(
    null,
    (handle) => {
      const url = new URL(request.url);
      const includeTypes = url.searchParams.get("types") === "true";
      const staffIdStr = url.searchParams.get("staffId");
      const staffId = staffIdStr ? parseInt(staffIdStr, 10) : undefined;
      const status = (url.searchParams.get("status") as HrLeaveRequestStatus) || undefined;
      const startDate = url.searchParams.get("startDate") || undefined;
      const endDate = url.searchParams.get("endDate") || undefined;
      return runCanonicalReadSnapshot(
        handle,
        "hr.leaves.request",
        async (q, scope) => {
          const allStaff = scope.granted("hr.leaves.approve") || scope.granted("hr.staff.manage");
          const viewerScope = { allStaff, userId: scope.userId };
          const requests = await listLeaveRequestsWith(q, { staffId, status, startDate, endDate }, viewerScope);
          if (includeTypes) {
            const types = await listLeaveTypesWith(q);
            const staff = await leaveStaffOptionsWith(q, viewerScope);
            return { requests, types, staff };
          }
          return requests;
        },
        { errorPrefix: "CANONICAL_HR_LEAVES_LIST", maxBytes: MAX_BYTES },
      );
    },
    "تعذّر تحميل الإجازات.",
  );
}

export async function canonicalHrLeavesPost(request: Request): Promise<NextResponse | null> {
  return canonicalHrRoute(
    request,
    async (handle, payload) => {
      const leaveTypeCode = (payload.leaveTypeCode || payload.leaveTypeId) as CreateLeaveRequestInput["leaveTypeCode"];
      if (!payload.staffId || !leaveTypeCode || !payload.startDate || !payload.endDate) {
        throw new CanonicalHrRefusal("missing_fields", 400, "يرجى تحديد الموظف ونوع الإجازة وتاريخ البدء والانتهاء.");
      }
      const start = new Date(String(payload.startDate));
      const end = new Date(String(payload.endDate));
      const diffDays = Math.round((end.getTime() - start.getTime()) / (1000 * 60 * 60 * 24)) + 1;
      const daysCount = payload.daysCount ? Number(payload.daysCount) : diffDays;
      const input: CreateLeaveRequestInput = {
        staffId: Number(payload.staffId),
        leaveTypeCode,
        startDate: String(payload.startDate),
        endDate: String(payload.endDate),
        daysCount,
        reason: String(payload.reason || "طلب إجازة"),
        isPartialDay: Boolean(payload.isPartialDay),
        partialHours: payload.partialHours ? Number(payload.partialHours) : null,
        attachmentRefs: (payload.attachmentRefs as CreateLeaveRequestInput["attachmentRefs"]) || [],
      };
      return withStaffOperation(getPool(), handle, "hr.leaves.request", async (client, opHandle) => {
        const caps = await staffOperationCapabilities(client, opHandle, "hr.leaves.request", ["hr.leaves.approve", "hr.staff.manage"]);
        const identity = await staffOperationIdentity(client, opHandle, "hr.leaves.request");
        return createLeaveRequestOn(
          client,
          input,
          identity,
          { allowAnyStaff: caps.has("hr.leaves.approve") || caps.has("hr.staff.manage") },
          () => assertStaffOperation(client, opHandle, "hr.leaves.request"),
        );
      });
    },
    "تعذّر رفع طلب الإجازة.",
    201,
    { fallbackStatus: 400 },
  );
}

export async function canonicalHrLeaveDetailGet(rawId: string): Promise<NextResponse | null> {
  return canonicalHrRoute(
    null,
    (handle) =>
      runCanonicalReadSnapshot(
        handle,
        "hr.leaves.request",
        async (q, scope) => {
          const allStaff = scope.granted("hr.leaves.approve") || scope.granted("hr.staff.manage");
          const list = await listLeaveRequestsWith(q, {}, { allStaff, userId: scope.userId });
          const found = list.find((item) => item.id === Number(rawId));
          if (!found) throw new CanonicalHrRefusal("leave_not_found", 404, "طلب الإجازة غير موجود.");
          return found;
        },
        { errorPrefix: "CANONICAL_HR_LEAVE_DETAIL", maxBytes: MAX_BYTES },
      ),
    "تعذّر جلب طلب الإجازة.",
  );
}

export async function canonicalHrLeavePatch(request: Request, rawId: string): Promise<NextResponse | null> {
  return canonicalHrRoute(
    request,
    async (handle, payload) => {
      const status = payload.status as "approved" | "rejected" | "cancelled" | undefined;
      if (!status) throw new CanonicalHrRefusal("missing_status", 400, "يرجى تحديد القرار (قبول أو رفض أو إلغاء).");
      return withStaffOperation(getPool(), handle, "hr.leaves.approve", async (client, opHandle) => {
        const identity = await staffOperationIdentity(client, opHandle, "hr.leaves.approve");
        const isOwner = await staffOperationIsProtectedOwner(client, opHandle, "hr.leaves.approve");
        return decideLeaveRequestOn(
          client,
          Number(rawId),
          status,
          typeof payload.decisionNotes === "string" && payload.decisionNotes ? payload.decisionNotes : "تحديث حالة الإجازة",
          identity,
          { forbidRequesterApproval: !isOwner },
          () => assertStaffOperation(client, opHandle, "hr.leaves.approve"),
        );
      });
    },
    "تعذّر اتخاذ قرار بشأن الإجازة.",
    200,
    { fallbackStatus: 400 },
  );
}

export async function canonicalHrLeaveBalancesGet(request: Request): Promise<NextResponse | null> {
  return canonicalHrRoute(
    null,
    async (handle) => {
      const url = new URL(request.url);
      const staffId = url.searchParams.get("staffId");
      if (!staffId) throw new CanonicalHrRefusal("missing_staff_id", 400, "يرجى تحديد الموظف لجلب أرصدة إجازاته.");
      const yearStr = url.searchParams.get("year");
      const year = yearStr ? parseInt(yearStr, 10) : currentClinicYear();
      return runCanonicalReadSnapshot(
        handle,
        "hr.leaves.request",
        (q, scope) => {
          const allStaff = scope.granted("hr.leaves.approve") || scope.granted("hr.staff.manage");
          return listLeaveBalancesWith(q, staffId, year, { allStaff, userId: scope.userId });
        },
        { errorPrefix: "CANONICAL_HR_LEAVE_BALANCES", maxBytes: MAX_BYTES },
      );
    },
    "تعذّر جلب أرصدة الإجازات.",
  );
}

export async function canonicalHrLeaveBalancesPost(request: Request): Promise<NextResponse | null> {
  return canonicalHrRoute(
    request,
    async (handle, payload) => {
      if (!payload.staffId || !payload.leaveTypeId || payload.allocatedDays === undefined) {
        throw new CanonicalHrRefusal("missing_fields", 400, "يرجى تحديد الموظف ونوع الإجازة وعدد الأيام المخصصة.");
      }
      const year = (payload.year as number) || currentClinicYear();
      return withStaffOperation(getPool(), handle, "hr.leaves.approve", async (client, opHandle) => {
        const identity = await staffOperationIdentity(client, opHandle, "hr.leaves.approve");
        const isOwner = await staffOperationIsProtectedOwner(client, opHandle, "hr.leaves.approve");
        return adjustLeaveBalanceOn(
          client,
          payload.staffId as string | number,
          String(payload.leaveTypeId),
          year,
          Number(payload.allocatedDays),
          typeof payload.reason === "string" && payload.reason ? payload.reason : "تعديل رصيد",
          identity,
          { allowSelf: isOwner },
          () => assertStaffOperation(client, opHandle, "hr.leaves.approve"),
        );
      });
    },
    "تعذّر تعديل الرصيد.",
    201,
    { fallbackStatus: 400 },
  );
}
