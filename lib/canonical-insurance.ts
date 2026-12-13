import "server-only";
import { NextResponse } from "next/server";
import { NO_STORE } from "./canonical-patient-http";
import { runCanonicalReadSnapshot } from "./canonical-read-snapshot";
import { getPatientWith, getPool, patientInDoctorScopeWith, type DbClient } from "./db";
import { bodyErrorResponse, readJsonBody } from "./http-body";
import {
  createInsuranceCompany,
  InsuranceError,
  listInsuranceApprovals,
  listInsuranceCompanies,
  listInsurancePayments,
  readInsuranceReceivablesStatement,
  recordInsuranceApproval,
  recordInsurancePayment,
  updateInsuranceCompany,
  voidInsuranceApproval,
} from "./insurance-db";
import { isCurrency, type Currency } from "./money";
import { JSON_BODY_LIMIT_BYTES } from "./security-limits";
import type { StaffRecordConstraint } from "./staff-capabilities";
import { staffAdmissionRefusal } from "./staff-capability-editor";
import {
  staffOperationIdentity,
  staffOperationPatientScope,
  withStaffOperation,
} from "./staff-operation-runtime";
import { selectRequestStaffEnvelope } from "./staff-session-admission";

const MAX_BYTES = 4 * 1024 * 1024;
const SESSION_ENDED = "انتهت الجلسة. سجّل الدخول من جديد.";

class CanonicalInsuranceRefusal extends Error {
  constructor(
    readonly code: string,
    readonly status: 400 | 401 | 403 | 404 | 409,
    message: string,
  ) {
    super(message);
    this.name = "CanonicalInsuranceRefusal";
  }
}

function insuranceFailure(error: unknown, fallback: string): NextResponse {
  if (error instanceof CanonicalInsuranceRefusal) {
    return NextResponse.json({ code: error.code, message: error.message }, { status: error.status, headers: NO_STORE });
  }
  if (error instanceof InsuranceError) {
    const status =
      error.code === "conflict"
        ? 409
        : error.code === "missing"
          ? 404
          : error.code === "forbidden"
            ? 403
            : 400;
    return NextResponse.json({ code: error.code, message: error.message }, { status, headers: NO_STORE });
  }
  const refusal = staffAdmissionRefusal(error);
  if (refusal) {
    return NextResponse.json({ code: refusal.code, message: refusal.message }, { status: refusal.status, headers: NO_STORE });
  }
  return NextResponse.json({ message: fallback }, { status: 500, headers: NO_STORE });
}

async function assertPatientInScope(
  q: Pick<DbClient, "query">,
  patientId: number,
  scope: StaffRecordConstraint,
): Promise<void> {
  if (scope.kind === "none") {
    throw new CanonicalInsuranceRefusal("patient_scope_none", 403, "نطاق ملفات المرضى غير مفعّل لهذا الحساب.");
  }
  const patient = await getPatientWith(q, patientId);
  if (!patient) {
    throw new CanonicalInsuranceRefusal("patient_not_found", 404, "ملف المريض غير موجود.");
  }
  if (scope.kind === "own") {
    const allowed = await patientInDoctorScopeWith(q, scope.clinicianPartyId, patientId);
    if (!allowed) {
      throw new CanonicalInsuranceRefusal("patient_not_found", 404, "ملف المريض غير موجود.");
    }
  }
}

/* ── 1) GET & POST /api/insurance/companies ───────────────────────────────── */

export async function canonicalInsuranceCompaniesGet(request: Request): Promise<NextResponse | null> {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: SESSION_ENDED }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind !== "canonical") return null;

  const url = new URL(request.url);
  const requestedActiveOnly = url.searchParams.get("activeOnly") === "true";

  try {
    const payload = await runCanonicalReadSnapshot(
      selected.handle,
      "read:insurance.companies",
      async (q, scope) => {
        const canManage = scope.granted("finance.parties.manage") || scope.granted("settings.finance.edit");
        const companies = await listInsuranceCompanies(
          { activeOnly: requestedActiveOnly || !canManage },
          q,
        );
        return { companies };
      },
      { errorPrefix: "CANONICAL_INSURANCE_COMPANIES", maxBytes: MAX_BYTES },
    );
    return NextResponse.json(payload, { headers: NO_STORE });
  } catch (error) {
    return insuranceFailure(error, "تعذّر تحميل شركات التأمين.");
  }
}

export async function canonicalInsuranceCompaniesPost(request: Request): Promise<NextResponse | null> {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: SESSION_ENDED }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind !== "canonical") return null;

  let raw: Record<string, unknown>;
  try {
    const body = await readJsonBody(request, JSON_BODY_LIMIT_BYTES);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ message: "بيانات غير صالحة." }, { status: 400, headers: NO_STORE });
    }
    raw = body as Record<string, unknown>;
  } catch (error) {
    const bounded = bodyErrorResponse(error);
    if (bounded) {
      bounded.headers.set("Cache-Control", "private, no-store");
      return bounded;
    }
    return NextResponse.json({ message: "بيانات غير صالحة." }, { status: 400, headers: NO_STORE });
  }

  try {
    const company = await withStaffOperation(
      getPool(),
      selected.handle,
      "finance.parties.manage",
      async (client, handle) => {
        const identity = await staffOperationIdentity(client, handle, "finance.parties.manage");
        const defaultCurrency: Currency = isCurrency(raw.defaultCurrency) ? raw.defaultCurrency : "YER";
        return createInsuranceCompany(
          {
            name: typeof raw.name === "string" ? raw.name : "",
            code: typeof raw.code === "string" ? raw.code : null,
            phone: typeof raw.phone === "string" ? raw.phone : null,
            email: typeof raw.email === "string" ? raw.email : null,
            contactPerson: typeof raw.contactPerson === "string" ? raw.contactPerson : null,
            defaultCurrency,
            ...(raw.defaultCoveragePercent !== undefined ? { defaultCoveragePercent: Number(raw.defaultCoveragePercent) } : {}),
            ...(raw.maxCoverageMinor !== undefined
              ? { maxCoverageMinor: raw.maxCoverageMinor === null || raw.maxCoverageMinor === "" ? null : Number(raw.maxCoverageMinor) }
              : {}),
            ...(typeof raw.receivableAccountCode === "string" ? { receivableAccountCode: raw.receivableAccountCode } : {}),
            ...(typeof raw.settlementAssetAccountCode === "string" ? { settlementAssetAccountCode: raw.settlementAssetAccountCode } : {}),
            note: typeof raw.note === "string" ? raw.note : null,
            createdBy: identity.username,
            actorRole: identity.role,
          },
          client,
        );
      },
    );
    return NextResponse.json({ company }, { status: 201, headers: NO_STORE });
  } catch (error) {
    return insuranceFailure(error, "تعذّر حفظ شركة التأمين.");
  }
}

/* ── 2) PATCH /api/insurance/companies/[id] ───────────────────────────────── */

export async function canonicalInsuranceCompanyPatch(request: Request, rawId: string): Promise<NextResponse | null> {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: SESSION_ENDED }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind !== "canonical") return null;

  const id = Number(rawId);
  if (!Number.isSafeInteger(id) || id <= 0) {
    return NextResponse.json({ message: "معرّف شركة التأمين غير صالح." }, { status: 400, headers: NO_STORE });
  }

  let raw: Record<string, unknown>;
  try {
    const body = await readJsonBody(request, JSON_BODY_LIMIT_BYTES);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ message: "بيانات غير صالحة." }, { status: 400, headers: NO_STORE });
    }
    raw = body as Record<string, unknown>;
  } catch (error) {
    const bounded = bodyErrorResponse(error);
    if (bounded) {
      bounded.headers.set("Cache-Control", "private, no-store");
      return bounded;
    }
    return NextResponse.json({ message: "بيانات غير صالحة." }, { status: 400, headers: NO_STORE });
  }

  try {
    const company = await withStaffOperation(
      getPool(),
      selected.handle,
      "finance.parties.manage",
      async (client, handle) => {
        const identity = await staffOperationIdentity(client, handle, "finance.parties.manage");
        return updateInsuranceCompany(
          {
            id,
            ...(typeof raw.name === "string" ? { name: raw.name } : {}),
            ...(raw.code !== undefined ? { code: typeof raw.code === "string" ? raw.code : null } : {}),
            ...(raw.phone !== undefined ? { phone: typeof raw.phone === "string" ? raw.phone : null } : {}),
            ...(raw.email !== undefined ? { email: typeof raw.email === "string" ? raw.email : null } : {}),
            ...(raw.contactPerson !== undefined ? { contactPerson: typeof raw.contactPerson === "string" ? raw.contactPerson : null } : {}),
            ...(raw.defaultCurrency !== undefined && isCurrency(raw.defaultCurrency) ? { defaultCurrency: raw.defaultCurrency } : {}),
            ...(raw.defaultCoveragePercent !== undefined ? { defaultCoveragePercent: Number(raw.defaultCoveragePercent) } : {}),
            ...(raw.maxCoverageMinor !== undefined
              ? { maxCoverageMinor: raw.maxCoverageMinor === null || raw.maxCoverageMinor === "" ? null : Number(raw.maxCoverageMinor) }
              : {}),
            ...(typeof raw.receivableAccountCode === "string" ? { receivableAccountCode: raw.receivableAccountCode } : {}),
            ...(typeof raw.settlementAssetAccountCode === "string" ? { settlementAssetAccountCode: raw.settlementAssetAccountCode } : {}),
            ...(typeof raw.isActive === "boolean" ? { isActive: raw.isActive } : {}),
            ...(raw.note !== undefined ? { note: typeof raw.note === "string" ? raw.note : null } : {}),
            updatedBy: identity.username,
            actorRole: identity.role,
          },
          client,
        );
      },
    );
    return NextResponse.json({ company }, { headers: NO_STORE });
  } catch (error) {
    return insuranceFailure(error, "تعذّر تحديث شركة التأمين.");
  }
}

/* ── 3) GET & POST /api/insurance/approvals ───────────────────────────────── */

export async function canonicalInsuranceApprovalsGet(request: Request): Promise<NextResponse | null> {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: SESSION_ENDED }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind !== "canonical") return null;

  const url = new URL(request.url);
  const patientIdRaw = url.searchParams.get("patientId");
  const invoiceIdRaw = url.searchParams.get("invoiceId");
  const companyIdRaw = url.searchParams.get("companyId");
  const currencyRaw = url.searchParams.get("currency");
  const statusRaw = url.searchParams.get("status");

  const patientId = patientIdRaw ? Number(patientIdRaw) : undefined;
  const invoiceId = invoiceIdRaw ? Number(invoiceIdRaw) : undefined;
  const companyId = companyIdRaw ? Number(companyIdRaw) : undefined;

  try {
    const payload = await runCanonicalReadSnapshot(
      selected.handle,
      "read:insurance.approvals",
      async (q, scope) => {
        const canViewClinicWide = scope.granted("reports.financial.view");
        let resolvedPatientId = patientId && Number.isSafeInteger(patientId) && patientId > 0 ? patientId : undefined;
        if (!canViewClinicWide) {
          if (!resolvedPatientId && invoiceId && Number.isSafeInteger(invoiceId) && invoiceId > 0) {
            const { rows } = await q.query<{ patient_id: number }>(
              "SELECT patient_id FROM invoices WHERE id = $1",
              [invoiceId],
            );
            resolvedPatientId = rows[0]?.patient_id;
          }
          if (!resolvedPatientId) {
            throw new CanonicalInsuranceRefusal(
              "clinic_wide_forbidden",
              403,
              "الاطلاع على موافقات التأمين بدون تحديد مريض يتطلب صلاحية التقارير المالية.",
            );
          }
          await assertPatientInScope(q, resolvedPatientId, scope.patientScope);
        } else if (resolvedPatientId && scope.patientScope.kind === "own") {
          await assertPatientInScope(q, resolvedPatientId, scope.patientScope);
        }

        const approvals = await listInsuranceApprovals(
          {
            patientId: resolvedPatientId,
            invoiceId: invoiceId && Number.isSafeInteger(invoiceId) && invoiceId > 0 ? invoiceId : undefined,
            companyId: canViewClinicWide && companyId && Number.isSafeInteger(companyId) && companyId > 0 ? companyId : undefined,
            currency: isCurrency(currencyRaw) ? (currencyRaw as Currency) : undefined,
            status: statusRaw === "active" || statusRaw === "voided" ? statusRaw : "all",
          },
          q,
        );
        return { approvals };
      },
      { errorPrefix: "CANONICAL_INSURANCE_APPROVALS", maxBytes: MAX_BYTES },
    );
    return NextResponse.json(payload, { headers: NO_STORE });
  } catch (error) {
    return insuranceFailure(error, "تعذّر تحميل موافقات التأمين.");
  }
}

export async function canonicalInsuranceApprovalsPost(request: Request): Promise<NextResponse | null> {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: SESSION_ENDED }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind !== "canonical") return null;

  let raw: Record<string, unknown>;
  try {
    const body = await readJsonBody(request, JSON_BODY_LIMIT_BYTES);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ message: "بيانات موافقة التأمين غير صالحة." }, { status: 400, headers: NO_STORE });
    }
    raw = body as Record<string, unknown>;
  } catch (error) {
    const bounded = bodyErrorResponse(error);
    if (bounded) {
      bounded.headers.set("Cache-Control", "private, no-store");
      return bounded;
    }
    return NextResponse.json({ message: "بيانات موافقة التأمين غير صالحة." }, { status: 400, headers: NO_STORE });
  }

  if (!isCurrency(raw.currency)) {
    return NextResponse.json({ message: "اختر عملة موافقة التأمين (YER/SAR/USD)." }, { status: 400, headers: NO_STORE });
  }
  const invoiceId = Number(raw.invoiceId);
  if (!Number.isSafeInteger(invoiceId) || invoiceId <= 0) {
    return NextResponse.json({ message: "اختر الفاتورة المرتبطة بالموافقة." }, { status: 400, headers: NO_STORE });
  }
  const headerKey = request.headers.get("idempotency-key")?.trim() || null;
  const bodyKey = typeof raw.idempotencyKey === "string" && raw.idempotencyKey.trim() ? raw.idempotencyKey.trim() : null;
  const currency = raw.currency;

  try {
    const result = await withStaffOperation(
      getPool(),
      selected.handle,
      "finance.invoices.create",
      async (client, handle) => {
        const pScope = await staffOperationPatientScope(client, handle, "finance.invoices.create");
        const { rows } = await client.query<{ patient_id: number }>(
          "SELECT patient_id FROM invoices WHERE id = $1",
          [invoiceId],
        );
        if (!rows[0]) {
          throw new CanonicalInsuranceRefusal("invoice_not_found", 404, "الفاتورة غير موجودة.");
        }
        await assertPatientInScope(client, Number(rows[0].patient_id), pScope);
        const identity = await staffOperationIdentity(client, handle, "finance.invoices.create");
        return recordInsuranceApproval(
          {
            insuranceCompanyId: Number(raw.insuranceCompanyId),
            invoiceId,
            planId: raw.planId !== undefined && raw.planId !== null && raw.planId !== "" ? Number(raw.planId) : null,
            approvalNumber: typeof raw.approvalNumber === "string" ? raw.approvalNumber : "",
            approvalDate: typeof raw.approvalDate === "string" ? raw.approvalDate : "",
            approvedMinor: Number(raw.approvedMinor),
            currency,
            note: typeof raw.note === "string" ? raw.note : null,
            idempotencyKey: headerKey ?? bodyKey,
            recordedBy: identity.username,
            actorRole: identity.role,
          },
          client,
        );
      },
    );
    return NextResponse.json(
      {
        approval: result.approval,
        replayed: result.replayed,
        creditBalanceAlert: result.creditBalanceAlert,
      },
      { status: result.replayed ? 200 : 201, headers: NO_STORE },
    );
  } catch (error) {
    return insuranceFailure(error, "تعذّر تسجيل موافقة التأمين.");
  }
}

/* ── 4) POST /api/insurance/approvals/[id]/void ───────────────────────────── */

export async function canonicalInsuranceApprovalVoidPost(request: Request, rawId: string): Promise<NextResponse | null> {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: SESSION_ENDED }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind !== "canonical") return null;

  const approvalId = Number(rawId);
  if (!Number.isSafeInteger(approvalId) || approvalId <= 0) {
    return NextResponse.json({ message: "معرّف موافقة التأمين غير صالح." }, { status: 400, headers: NO_STORE });
  }

  let raw: Record<string, unknown>;
  try {
    const body = await readJsonBody(request, JSON_BODY_LIMIT_BYTES);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ message: "سبب الإلغاء مطلوب." }, { status: 400, headers: NO_STORE });
    }
    raw = body as Record<string, unknown>;
  } catch (error) {
    const bounded = bodyErrorResponse(error);
    if (bounded) {
      bounded.headers.set("Cache-Control", "private, no-store");
      return bounded;
    }
    return NextResponse.json({ message: "سبب الإلغاء مطلوب." }, { status: 400, headers: NO_STORE });
  }

  try {
    const approval = await withStaffOperation(
      getPool(),
      selected.handle,
      "finance.invoices.cancel",
      async (client, handle) => {
        const pScope = await staffOperationPatientScope(client, handle, "finance.invoices.cancel");
        const { rows } = await client.query<{ patient_id: number }>(
          "SELECT patient_id FROM insurance_approvals WHERE id = $1",
          [approvalId],
        );
        if (!rows[0]) {
          throw new CanonicalInsuranceRefusal("approval_not_found", 404, "موافقة التأمين غير موجودة.");
        }
        await assertPatientInScope(client, Number(rows[0].patient_id), pScope);
        const identity = await staffOperationIdentity(client, handle, "finance.invoices.cancel");
        return voidInsuranceApproval(
          {
            approvalId,
            reason: typeof raw.reason === "string" ? raw.reason : "",
            voidedBy: identity.username,
            actorRole: identity.role,
          },
          client,
        );
      },
    );
    return NextResponse.json({ approval }, { headers: NO_STORE });
  } catch (error) {
    return insuranceFailure(error, "تعذّر إلغاء موافقة التأمين.");
  }
}

/* ── 5) GET & POST /api/insurance/payments ────────────────────────────────── */

export async function canonicalInsurancePaymentsGet(request: Request): Promise<NextResponse | null> {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: SESSION_ENDED }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind !== "canonical") return null;

  const url = new URL(request.url);
  const companyId = url.searchParams.get("companyId") ? Number(url.searchParams.get("companyId")) : undefined;
  const approvalId = url.searchParams.get("approvalId") ? Number(url.searchParams.get("approvalId")) : undefined;
  const invoiceId = url.searchParams.get("invoiceId") ? Number(url.searchParams.get("invoiceId")) : undefined;
  const currencyRaw = url.searchParams.get("currency");

  try {
    const payload = await runCanonicalReadSnapshot(
      selected.handle,
      "read:insurance.payments",
      async (q, scope) => {
        const canViewClinicWide = scope.granted("reports.financial.view");
        if (!canViewClinicWide && scope.patientScope.kind !== "all") {
          if (scope.patientScope.kind === "none") {
            throw new CanonicalInsuranceRefusal("patient_scope_none", 403, "عرض سندات التأمين على مستوى العيادة يتطلب صلاحية التقارير المالية.");
          }
          if (!invoiceId && !approvalId) {
            throw new CanonicalInsuranceRefusal("clinic_wide_forbidden", 403, "عرض سندات التأمين على مستوى العيادة يتطلب صلاحية التقارير المالية.");
          }
          if (invoiceId && Number.isSafeInteger(invoiceId) && invoiceId > 0) {
            const { rows } = await q.query<{ patient_id: number }>("SELECT patient_id FROM invoices WHERE id = $1", [invoiceId]);
            if (!rows[0]) throw new CanonicalInsuranceRefusal("invoice_not_found", 404, "الفاتورة غير موجودة.");
            await assertPatientInScope(q, Number(rows[0].patient_id), scope.patientScope);
          } else if (approvalId && Number.isSafeInteger(approvalId) && approvalId > 0) {
            const { rows } = await q.query<{ patient_id: number }>("SELECT patient_id FROM insurance_approvals WHERE id = $1", [approvalId]);
            if (!rows[0]) throw new CanonicalInsuranceRefusal("approval_not_found", 404, "الموافقة غير موجودة.");
            await assertPatientInScope(q, Number(rows[0].patient_id), scope.patientScope);
          }
        }
        const payments = await listInsurancePayments(
          {
            companyId: companyId && Number.isSafeInteger(companyId) && companyId > 0 ? companyId : undefined,
            approvalId: approvalId && Number.isSafeInteger(approvalId) && approvalId > 0 ? approvalId : undefined,
            invoiceId: invoiceId && Number.isSafeInteger(invoiceId) && invoiceId > 0 ? invoiceId : undefined,
            currency: isCurrency(currencyRaw) ? (currencyRaw as Currency) : undefined,
          },
          q,
        );
        return { payments };
      },
      { errorPrefix: "CANONICAL_INSURANCE_PAYMENTS", maxBytes: MAX_BYTES },
    );
    return NextResponse.json(payload, { headers: NO_STORE });
  } catch (error) {
    return insuranceFailure(error, "تعذّر تحميل تحصيلات شركات التأمين.");
  }
}

export async function canonicalInsurancePaymentsPost(request: Request): Promise<NextResponse | null> {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: SESSION_ENDED }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind !== "canonical") return null;

  let raw: Record<string, unknown>;
  try {
    const body = await readJsonBody(request, JSON_BODY_LIMIT_BYTES);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ message: "بيانات دفعة التأمين غير صالحة." }, { status: 400, headers: NO_STORE });
    }
    raw = body as Record<string, unknown>;
  } catch (error) {
    const bounded = bodyErrorResponse(error);
    if (bounded) {
      bounded.headers.set("Cache-Control", "private, no-store");
      return bounded;
    }
    return NextResponse.json({ message: "بيانات دفعة التأمين غير صالحة." }, { status: 400, headers: NO_STORE });
  }

  if (!isCurrency(raw.currency)) {
    return NextResponse.json({ message: "عملة الدفعة غير صالحة." }, { status: 400, headers: NO_STORE });
  }
  const kind = raw.kind === "refund" ? ("refund" as const) : ("payment" as const);
  const method = raw.method === "cash" ? ("cash" as const) : ("transfer" as const);
  const action = kind === "refund" ? ("finance.payments.refund" as const) : ("finance.payments.collect" as const);
  const approvalId = Number(raw.approvalId);
  if (!Number.isSafeInteger(approvalId) || approvalId <= 0) {
    return NextResponse.json({ message: "اختر موافقة التأمين المرتبطة بالتحصيل." }, { status: 400, headers: NO_STORE });
  }
  const headerKey = request.headers.get("idempotency-key")?.trim() || null;
  const bodyKey = typeof raw.idempotencyKey === "string" && raw.idempotencyKey.trim() ? raw.idempotencyKey.trim() : null;
  const currency = raw.currency;

  try {
    const result = await withStaffOperation(getPool(), selected.handle, action, async (client, handle) => {
      const pScope = await staffOperationPatientScope(client, handle, action);
      const { rows } = await client.query<{ patient_id: number }>(
        "SELECT patient_id FROM insurance_approvals WHERE id = $1",
        [approvalId],
      );
      if (!rows[0]) {
        throw new CanonicalInsuranceRefusal("approval_not_found", 404, "موافقة التأمين غير موجودة.");
      }
      await assertPatientInScope(client, Number(rows[0].patient_id), pScope);

      if (method === "cash") {
        const { rows: shiftRows } = await client.query<{ id: number }>(
          "SELECT id FROM cashier_shifts WHERE status = 'open' ORDER BY id DESC LIMIT 1 FOR SHARE",
        );
        if (!shiftRows[0]) {
          throw new CanonicalInsuranceRefusal(
            "open_shift_required",
            409,
            "التحصيل أو الرد النقدي لشركة التأمين يتطلب وردية صندوق مفتوحة.",
          );
        }
      }

      const identity = await staffOperationIdentity(client, handle, action);
      return recordInsurancePayment(
        {
          approvalId,
          kind,
          reversalOfId: raw.reversalOfId !== undefined && raw.reversalOfId !== null && raw.reversalOfId !== "" ? Number(raw.reversalOfId) : null,
          amountMinor: Number(raw.amountMinor),
          currency,
          method,
          paymentDate: typeof raw.paymentDate === "string" ? raw.paymentDate : "",
          referenceNumber: typeof raw.referenceNumber === "string" ? raw.referenceNumber : null,
          note: typeof raw.note === "string" ? raw.note : null,
          idempotencyKey: headerKey ?? bodyKey,
          recordedBy: identity.username,
          actorRole: identity.role,
        },
        client,
      );
    });
    return NextResponse.json(
      {
        payment: result.payment,
        approval: result.approval,
        replayed: result.replayed,
      },
      { status: result.replayed ? 200 : 201, headers: NO_STORE },
    );
  } catch (error) {
    return insuranceFailure(error, "تعذّر تسجيل دفعة شركة التأمين.");
  }
}

/* ── 6) GET /api/insurance/receivables ────────────────────────────────────── */

export async function canonicalInsuranceReceivablesGet(request: Request): Promise<NextResponse | null> {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: SESSION_ENDED }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind !== "canonical") return null;

  const url = new URL(request.url);
  const companyId = url.searchParams.get("companyId") ? Number(url.searchParams.get("companyId")) : undefined;
  const currencyRaw = url.searchParams.get("currency");

  try {
    const report = await runCanonicalReadSnapshot(
      selected.handle,
      "read:insurance.receivables",
      async (q) =>
        readInsuranceReceivablesStatement(
          {
            companyId: companyId && Number.isSafeInteger(companyId) && companyId > 0 ? companyId : undefined,
            currency: isCurrency(currencyRaw) ? (currencyRaw as Currency) : undefined,
          },
          q,
        ),
      { errorPrefix: "CANONICAL_INSURANCE_RECEIVABLES", maxBytes: MAX_BYTES },
    );
    return NextResponse.json(report, { headers: NO_STORE });
  } catch (error) {
    return insuranceFailure(error, "تعذّر تحميل كشف ذمم شركات التأمين.");
  }
}
