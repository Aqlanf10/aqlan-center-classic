import "server-only";
import { NextResponse } from "next/server";
import { CanonicalHrRefusal, canonicalHrFailure, canonicalHrRoute } from "./canonical-hr-http";
import { NO_STORE } from "./canonical-patient-http";
import { runCanonicalReadSnapshot } from "./canonical-read-snapshot";
import { getPool } from "./db";
import {
  HrPayrollError,
  approvePayrollRunOn,
  calculatePayrollRunOn,
  closePayrollPeriodOn,
  disburseEntireRunOn,
  disbursePayrollItemOn,
  findDisbursementByRequestId,
  getHrReportSummaryWith,
  getHrSettings,
  getOrCreatePayrollPeriodOn,
  getPayrollRunByIdWith,
  listPayrollItemsWith,
  listPayrollPeriodsWith,
  listPayrollRunsWith,
  replayDisbursementWith,
  reversePayrollDisbursementOn,
  updateHrSettingsOn,
  type DisburseInput,
  type HrSettingsPayload,
} from "./hr-payroll";
import { readHrPayrollHistoryWith } from "./hr-payroll-temporal-read";
import { immutableJson } from "./hr-temporal";
import { readHrPolicyHistories } from "./hr-temporal-read";
import { historyFail } from "./hr-temporal-request";
import { HR_TEMPORAL_ACTIVATION, requireHrHistorySchema } from "./hr-temporal-write";
import type { Currency } from "./money";
import {
  assertStaffOperation,
  staffOperationIdentity,
  staffOperationIsProtectedOwner,
  withStaffOperation,
} from "./staff-operation-runtime";
import { selectRequestStaffEnvelope } from "./staff-session-admission";

const MAX_BYTES = 4 * 1024 * 1024;
const MAX_PG_INT = 2_147_483_647;

/* ── 1) /api/hr/payroll/periods ──────────────────────────────────────────── */

export async function canonicalHrPayrollPeriodsGet(): Promise<NextResponse | null> {
  return canonicalHrRoute(
    null,
    (handle) =>
      runCanonicalReadSnapshot(handle, "hr.payroll.manage", (q) => listPayrollPeriodsWith(q), {
        errorPrefix: "CANONICAL_HR_PAYROLL_PERIODS",
        maxBytes: MAX_BYTES,
      }),
    "تعذّر تحميل فترات المسير.",
  );
}

export async function canonicalHrPayrollPeriodsPost(request: Request): Promise<NextResponse | null> {
  return canonicalHrRoute(
    request,
    async (handle, payload) => {
      const periodMonth = typeof payload.periodMonth === "string" ? payload.periodMonth : "";
      if (!periodMonth || !/^\d{4}-\d{2}$/.test(periodMonth)) {
        throw new CanonicalHrRefusal("invalid_period", 400, "صيغة الشهر يجب أن تكون YYYY-MM (مثلاً 2026-10).");
      }
      if (payload.action === "close") {
        const closed = await withStaffOperation(getPool(), handle, "hr.payroll.manage", async (client, opHandle) => {
          const identity = await staffOperationIdentity(client, opHandle, "hr.payroll.manage");
          return closePayrollPeriodOn(client, periodMonth, identity, () => assertStaffOperation(client, opHandle, "hr.payroll.manage"));
        });
        return { __canonicalHttpStatus: 200, payload: closed };
      }
      const period = await withStaffOperation(getPool(), handle, "hr.payroll.manage", async (client, opHandle) => {
        const identity = await staffOperationIdentity(client, opHandle, "hr.payroll.manage");
        return getOrCreatePayrollPeriodOn(client, periodMonth, identity, () => assertStaffOperation(client, opHandle, "hr.payroll.manage"));
      });
      return { __canonicalHttpStatus: 201, payload: period };
    },
    "تعذّر معالجة فترة المسير.",
  );
}

/* ── 2) /api/hr/payroll/runs ─────────────────────────────────────────────── */

export async function canonicalHrPayrollRunsGet(request: Request): Promise<NextResponse | null> {
  return canonicalHrRoute(
    null,
    async (handle) => {
      const url = new URL(request.url);
      const id = url.searchParams.get("id");
      const periodId = url.searchParams.get("periodId");
      if (!id && !periodId) {
        throw new CanonicalHrRefusal("missing_period", 400, "يرجى تحديد فترة المسير.");
      }
      return runCanonicalReadSnapshot(
        handle,
        "hr.payroll.manage",
        async (q) => {
          if (id) {
            const run = await getPayrollRunByIdWith(q, id);
            if (!run) throw new CanonicalHrRefusal("run_not_found", 404, "المسير غير موجود.");
            const items = await listPayrollItemsWith(q, run.id);
            return { ...run, items };
          }
          return listPayrollRunsWith(q, periodId!);
        },
        { errorPrefix: "CANONICAL_HR_PAYROLL_RUNS", maxBytes: MAX_BYTES },
      );
    },
    "تعذّر تحميل مسيرات الرواتب.",
  );
}

export async function canonicalHrPayrollRunsPost(request: Request): Promise<NextResponse | null> {
  return canonicalHrRoute(
    request,
    async (handle, payload) => {
      if (payload.action === "approve") {
        if (!payload.runId) throw new CanonicalHrRefusal("missing_run_id", 400, "يرجى تحديد مسير الرواتب للاعتماد.");
        const approved = await withStaffOperation(getPool(), handle, "hr.payroll.manage", async (client, opHandle) => {
          const identity = await staffOperationIdentity(client, opHandle, "hr.payroll.manage");
          const isOwner = await staffOperationIsProtectedOwner(client, opHandle, "hr.payroll.manage");
          return approvePayrollRunOn(
            client,
            payload.runId as string | number,
            identity,
            { forbidSelfApproval: !isOwner },
            () => assertStaffOperation(client, opHandle, "hr.payroll.manage"),
          );
        });
        return { __canonicalHttpStatus: 200, payload: approved };
      }
      if (payload.action === "calculate") {
        if (!payload.periodId || !payload.currency) {
          throw new CanonicalHrRefusal("missing_calculate_args", 400, "يرجى تحديد الفترة والعملة لحساب المسير.");
        }
        const calculated = await withStaffOperation(getPool(), handle, "hr.payroll.manage", async (client, opHandle) => {
          const identity = await staffOperationIdentity(client, opHandle, "hr.payroll.manage");
          return calculatePayrollRunOn(
            client,
            payload.periodId as string | number,
            payload.currency as Currency,
            identity,
            () => assertStaffOperation(client, opHandle, "hr.payroll.manage"),
          );
        });
        return { __canonicalHttpStatus: 201, payload: calculated };
      }
      throw new CanonicalHrRefusal("invalid_action", 400, "العملية غير صالحة.");
    },
    "تعذّر معالجة مسير الرواتب.",
  );
}

/* ── 3) /api/hr/payroll/disburse ─────────────────────────────────────────── */

export async function canonicalHrPayrollDisburseGet(request: Request): Promise<NextResponse | null> {
  return canonicalHrRoute(
    null,
    async (handle) => {
      const key = new URL(request.url).searchParams.get("clientRequestId");
      if (!key || key.length < 8 || key.length > 100) {
        throw new CanonicalHrRefusal("invalid_request_key", 400, "مفتاح الطلب غير صالح.");
      }
      const disbursement = await runCanonicalReadSnapshot(
        handle,
        "hr.payroll.manage",
        (q) => findDisbursementByRequestId(key, q),
        { errorPrefix: "CANONICAL_HR_PAYROLL_DISBURSE_READ", maxBytes: MAX_BYTES },
      );
      return { disbursement };
    },
    "تعذّر التحقق من نتيجة الصرف؛ أعد المحاولة بالمفتاح نفسه.",
    200,
    { fallbackStatus: 503 },
  );
}

export async function canonicalHrPayrollDisbursePost(request: Request): Promise<NextResponse | null> {
  return canonicalHrRoute(
    request,
    async (handle, p) => {
      if (p.action === "reverse") {
        if (typeof p.reason !== "string" || (typeof p.disbursementId !== "string" && typeof p.disbursementId !== "number")) {
          throw new CanonicalHrRefusal("invalid_reversal", 400, "حدّد حركة الصرف وسبب العكس.");
        }
        const disbursement = await withStaffOperation(getPool(), handle, "hr.payroll.manage", async (client, opHandle) => {
          const identity = await staffOperationIdentity(client, opHandle, "hr.payroll.manage");
          return reversePayrollDisbursementOn(
            client,
            p.disbursementId as string | number,
            { reason: p.reason as string },
            identity,
            () => assertStaffOperation(client, opHandle, "hr.payroll.manage"),
          );
        });
        return { __canonicalHttpStatus: 200, payload: { success: true, disbursement } };
      }

      if (p.action !== undefined && p.action !== "disburse") {
        throw new CanonicalHrRefusal("invalid_action", 400, "العملية غير صالحة.");
      }
      if (typeof p.clientRequestId !== "string" || !p.clientRequestId.trim()) {
        throw new CanonicalHrRefusal("request_key_required", 400, "مفتاح الطلب مطلوب لمنع تكرار الصرف عند انقطاع الشبكة.");
      }
      for (const k of ["paymentMethod", "referenceNumber", "notes", "safeOrBankId"] as const) {
        if (p[k] !== undefined && p[k] !== null && typeof p[k] !== "string") {
          throw new CanonicalHrRefusal("invalid_input", 400, "بيانات الصرف غير صالحة.");
        }
      }
      if (p.amountMinor !== undefined && typeof p.amountMinor !== "number") {
        throw new CanonicalHrRefusal("invalid_amount", 400, "المبلغ غير صالح.");
      }
      if (p.components !== undefined && (typeof p.components !== "object" || p.components === null || Array.isArray(p.components))) {
        throw new CanonicalHrRefusal("invalid_components", 400, "توزيع الصرف غير صالح.");
      }

      const input: DisburseInput = {
        amountMinor: p.amountMinor as number | undefined,
        components: p.components as DisburseInput["components"],
        paymentMethod: p.paymentMethod as string | undefined,
        referenceNumber: p.referenceNumber as string | null | undefined,
        notes: p.notes as string | null | undefined,
        clientRequestId: p.clientRequestId,
        safeOrBankId: p.safeOrBankId as string | null | undefined,
      };

      if (p.disburseAll === true) {
        if (typeof p.runId !== "number" && typeof p.runId !== "string") {
          throw new CanonicalHrRefusal("invalid_id", 400, "حدّد مسير الرواتب.");
        }
        const disbursements = await withStaffOperation(getPool(), handle, "hr.payroll.manage", async (client, opHandle) => {
          const identity = await staffOperationIdentity(client, opHandle, "hr.payroll.manage");
          return disburseEntireRunOn(
            client,
            p.runId as string | number,
            input,
            identity,
            () => assertStaffOperation(client, opHandle, "hr.payroll.manage"),
          );
        });
        return { __canonicalHttpStatus: 201, payload: { success: true, disbursements } };
      }

      if (typeof p.itemId !== "number" && typeof p.itemId !== "string") {
        throw new CanonicalHrRefusal("invalid_id", 400, "حدّد بند المستحق.");
      }
      try {
        const disbursement = await withStaffOperation(getPool(), handle, "hr.payroll.manage", async (client, opHandle) => {
          const identity = await staffOperationIdentity(client, opHandle, "hr.payroll.manage");
          return disbursePayrollItemOn(
            client,
            p.itemId as string | number,
            input,
            identity,
            () => assertStaffOperation(client, opHandle, "hr.payroll.manage"),
          );
        });
        return { __canonicalHttpStatus: disbursement.replayed ? 200 : 201, payload: { success: true, disbursement } };
      } catch (error) {
        if (!(error instanceof HrPayrollError) && input.clientRequestId) {
          const recovered = await runCanonicalReadSnapshot(
            handle,
            "hr.payroll.manage",
            (q, scope) => replayDisbursementWith(q, p.itemId as string | number, input, { userId: scope.userId, username: scope.username, role: scope.role }),
            { errorPrefix: "CANONICAL_HR_PAYROLL_DISBURSE_RECOVERY", maxBytes: MAX_BYTES },
          ).catch(() => null);
          if (recovered) {
            return { __canonicalHttpStatus: 200, payload: { success: true, disbursement: recovered } };
          }
        }
        throw error;
      }
    },
    "لم تتأكد نتيجة الصرف؛ تحقق أو أعد الطلب نفسه بالمفتاح نفسه.",
    201,
    { fallbackStatus: 503, fallbackCode: "outcome_uncertain" },
  );
}

/* ── 4) /api/hr/payroll/history-preview ──────────────────────────────────── */

export async function canonicalHrPayrollHistoryPreviewGet(request: Request): Promise<NextResponse | null> {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ code: "unauthenticated", message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind !== "canonical") return null;

  try {
    const params = new URL(request.url).searchParams;
    for (const key of params.keys()) {
      if (!["staffId", "from", "to"].includes(key)) {
        historyFail("invalid_request", "اختر الموظف وحدود الفترة فقط؛ لا يقبل الطلب صلاحيات أو قرار تناسب من العميل.", 400);
      }
    }
    const rawStaffId = params.get("staffId") ?? "";
    const staffId = Number(rawStaffId);
    if (!/^[1-9]\d*$/.test(rawStaffId) || !Number.isSafeInteger(staffId) || staffId > MAX_PG_INT) {
      historyFail("invalid_request", "اختر الموظف وحدود الفترة فقط؛ لا يقبل الطلب صلاحيات أو قرار تناسب من العميل.", 400);
    }
    const from = params.get("from") ?? "";
    const to = params.get("to") ?? "";
    const preview = await runCanonicalReadSnapshot(
      selected.handle,
      "hr.payroll.manage",
      (q) => readHrPayrollHistoryWith(q, staffId, from, to),
      { errorPrefix: "CANONICAL_HR_PAYROLL_HISTORY_PREVIEW", maxBytes: MAX_BYTES },
    );
    return NextResponse.json(preview, { headers: NO_STORE });
  } catch (error) {
    return canonicalHrFailure(
      error,
      "تعذّر تأكيد النتيجة. احتفظ بمفتاح الطلب ومحتواه وأعد الطلب نفسه للتحقق.",
      500,
      "outcome_unconfirmed",
    );
  }
}

/* ── 5) /api/hr/reports ──────────────────────────────────────────────────── */

export async function canonicalHrReportsGet(): Promise<NextResponse | null> {
  return canonicalHrRoute(
    null,
    (handle) =>
      runCanonicalReadSnapshot(
        handle,
        "hr.reports.view",
        (q, scope) => getHrReportSummaryWith(q, { includePayrollMoney: scope.granted("hr.payroll.manage") }),
        { errorPrefix: "CANONICAL_HR_REPORTS", maxBytes: MAX_BYTES },
      ),
    "تعذّر استخراج تقارير الموارد البشرية.",
  );
}

/* ── 6) /api/hr/settings & /api/hr/settings/history ──────────────────────── */

export async function canonicalHrSettingsGet(): Promise<NextResponse | null> {
  return canonicalHrRoute(
    null,
    (handle) =>
      runCanonicalReadSnapshot(handle, "hr.settings.edit", (q) => getHrSettings(q), {
        errorPrefix: "CANONICAL_HR_SETTINGS_READ",
        maxBytes: MAX_BYTES,
      }),
    "تعذّر جلب إعدادات الموارد البشرية.",
  );
}

export async function canonicalHrSettingsPatch(request: Request): Promise<NextResponse | null> {
  return canonicalHrRoute(
    request,
    (handle, payload) =>
      withStaffOperation(getPool(), handle, "hr.settings.edit", async (client, opHandle) => {
        const identity = await staffOperationIdentity(client, opHandle, "hr.settings.edit");
        return updateHrSettingsOn(
          client,
          payload as Partial<HrSettingsPayload>,
          identity,
          () => assertStaffOperation(client, opHandle, "hr.settings.edit"),
        );
      }),
    "تعذّر حفظ إعدادات الموارد البشرية.",
  );
}

export async function canonicalHrSettingsHistoryGet(): Promise<NextResponse | null> {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ code: "unauthenticated", message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind !== "canonical") return null;

  try {
    const policies = await runCanonicalReadSnapshot(
      selected.handle,
      "hr.settings.edit",
      async (q) => {
        await requireHrHistorySchema(q);
        return readHrPolicyHistories(q);
      },
      { errorPrefix: "CANONICAL_HR_SETTINGS_HISTORY", maxBytes: MAX_BYTES },
    );
    return NextResponse.json(
      immutableJson({
        activation: HR_TEMPORAL_ACTIVATION,
        policies,
        warning: "شروط موثقة وليست معادلات مالية؛ غياب السياسة أو اعتمادها يبقى غير محسوم.",
      }),
      { headers: NO_STORE },
    );
  } catch (error) {
    return canonicalHrFailure(
      error,
      "تعذّر تأكيد النتيجة. احتفظ بمفتاح الطلب ومحتواه وأعد الطلب نفسه للتحقق.",
      500,
      "outcome_unconfirmed",
    );
  }
}
