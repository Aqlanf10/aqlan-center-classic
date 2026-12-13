import "server-only";
import { NextResponse } from "next/server";
import { NO_STORE } from "./canonical-patient-http";
import { runCanonicalReadSnapshot, type CanonicalSnapshotScope } from "./canonical-read-snapshot";
import { exportFileName } from "./csv";
import { DailyClinicExpenseIntegrityError } from "./daily-clinic-expense-report";
import {
  getDailyClinicReportToday,
  loadDailyClinicReportSource,
} from "./daily-clinic-report";
import {
  buildDailyClinicReport,
  DailyClinicReportIntegrityError,
  isDailyClinicReportDate,
} from "./daily-clinic-report-model";
import {
  auditActorsWith,
  CLINIC_TIME_ZONE,
  executiveKpisWith,
  getPatientWith,
  getPool,
  getSettingsWith,
  labCountsWith,
  listAppointmentsByDateWith,
  listAuditWith,
  listVisitsByDateWith,
  patientInDoctorScopeWith,
  todayPlannedVisitsWith,
} from "./db";
import { executiveCsv } from "./executive";
import { bodyErrorResponse, readJsonBody } from "./http-body";
import { ReclassificationProofError } from "./invoice-currency-reclassification";
import { JOURNAL_REVIEW_RESPONSE, JournalReadIntegrityError } from "./journal-read-integrity";
import { parseOperationalQuery } from "./leadership-operations";
import { readOperationalOverview } from "./leadership-operations-db";
import { parsePulseQuery } from "./leadership-pulse";
import { readLeadershipPulse } from "./leadership-pulse-db";
import { FinancialCurrencyIntegrityError } from "./money";
import { dayReport, tomorrowLoad } from "./report";
import { canAccessUnifiedReport, isDisbursementReport, isKnownUnifiedReport, type UnifiedReportId } from "./report-access";
import { REPORT_TEMPLATES, type ReportTemplate } from "./report-templates";
import {
  buildReportWith,
  dbTodayISOWith,
  parseFilters,
  ReportInputError,
  reportOptionsWith,
  validateCustomReportRange,
} from "./reports";
import {
  availableCopyNameWith,
  createSavedReportOn,
  deleteSavedReportOn,
  getVisibleSavedReportWith,
  listSavedReportsWith,
  normalizeReportSection,
  normalizeSavedReportName,
  normalizeSavedReportQuery,
  SavedReportInputError,
  updateSavedReportOn,
  type ReportSectionId,
} from "./saved-reports";
import { addDays, clinicDateString } from "./schedule";
import { JSON_BODY_LIMIT_BYTES } from "./security-limits";
import { chairCount } from "./settings";
import { SETTING_KEY_CLASSES } from "./settings-capabilities";
import { staffAdmissionRefusal } from "./staff-capability-editor";
import type { StaffCapability } from "./staff-capability-catalogue";
import type { VerifiedDurableSession } from "./staff-durable-session";
import {
  staffOperationCapabilities,
  staffOperationIdentity,
  staffOperationIsProtectedOwner,
  withStaffOperation,
} from "./staff-operation-runtime";

const MAX_REPORT_BYTES = 8 * 1024 * 1024;

class ReportRouteRefusal extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code = "report_route_refused",
    readonly customBody?: unknown,
  ) {
    super(message);
  }
}

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

const DAILY_CLINIC_HEADERS = {
  "Cache-Control": "private, no-store, max-age=0",
  Pragma: "no-cache",
  Vary: "Cookie, Authorization",
} as const;

function json(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: NO_STORE });
}

function routeFailure(error: unknown, fallbackMessage: string, statusOnUnexpected = 500): NextResponse {
  if (error instanceof ReportRouteRefusal) {
    if (error.customBody !== undefined) {
      return json(error.customBody, error.status);
    }
    return json({ message: error.message, code: error.code }, error.status);
  }
  const refusal = staffAdmissionRefusal(error);
  if (refusal) {
    return json({ message: refusal.message, code: refusal.code }, refusal.status);
  }
  return json({ message: fallbackMessage }, statusOnUnexpected);
}

// ─── /api/audit ──────────────────────────────────────────────────────────────

const MONEY_DETAIL_KEYS = new Set([
  "المبلغ",
  "الإجمالي",
  "الصافي",
  "الخصم",
  "السعر",
  "سعر_الوحدة",
  "التكلفة",
  "تكلفة_الوحدة",
  "المتبقي",
  "المدفوع",
  "قبل_القيمة",
  "بعد_القيمة",
  "الرصيد",
  "الراتب",
  "العمولة",
  "amount",
  "amountMinor",
  "totalMinor",
  "netMinor",
  "discountMinor",
  "unitPriceMinor",
  "unitCostMinor",
  "costMinor",
  "priceMinor",
  "balanceMinor",
  "payTerms",
  "commissionConfig",
]);

function canSeeAuditEntryMoney(
  action: string,
  entity: string | null,
  details: Record<string, unknown> | null,
  scope: CanonicalSnapshotScope,
): boolean {
  if (scope.isProtectedOwner()) return true;
  if (entity === "clinic_setting" || action.startsWith("clinic_settings.")) {
    const key = typeof details?.["المفتاح"] === "string" ? details["المفتاح"] : "";
    if (key && Object.prototype.hasOwnProperty.call(SETTING_KEY_CLASSES, key)) {
      if (SETTING_KEY_CLASSES[key]?.class === "finance") {
        return scope.granted("reports.financial.view") || scope.granted("settings.finance.edit");
      }
    }
    return true;
  }
  if (action.startsWith("inventory.") || action.startsWith("material_rate.") || entity === "material_rates") {
    return scope.granted("finance.cost-prices.view") || scope.granted("inventory.costs.view");
  }
  if (action.startsWith("service.")) {
    return scope.granted("finance.service-prices.view");
  }
  if (action.startsWith("invoice.") || entity === "invoice") {
    return scope.granted("finance.invoices.view") || scope.granted("reports.financial.view");
  }
  if (action.startsWith("payment.") || action.startsWith("shift.") || entity === "payment" || entity === "shift") {
    return scope.granted("finance.payments.view") || scope.granted("finance.patient-ledger.view") || scope.granted("reports.financial.view");
  }
  if (action.startsWith("expense.") || entity === "expense") {
    return scope.granted("finance.expenses.view") || scope.granted("reports.financial.view");
  }
  if (action.startsWith("payable.") || action.startsWith("supplier.") || entity === "payable") {
    return scope.granted("finance.suppliers.view") || scope.granted("reports.financial.view");
  }
  if (action.includes("commission")) {
    return scope.granted("finance.commissions.view-all") || scope.granted("finance.commissions.manage-rates");
  }
  if (action.startsWith("hr.") || entity?.startsWith("hr_")) {
    return scope.granted("hr.payroll.manage");
  }
  return scope.granted("reports.financial.view");
}

function projectAuditDetails(
  action: string,
  entity: string | null,
  details: Record<string, unknown> | null,
  scope: CanonicalSnapshotScope,
): Record<string, unknown> | null {
  if (!details || typeof details !== "object" || Array.isArray(details)) return details;
  if (canSeeAuditEntryMoney(action, entity, details, scope)) return details;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(details)) {
    if (MONEY_DETAIL_KEYS.has(k)) continue;
    if ((entity === "clinic_setting" || action.startsWith("clinic_settings.")) && (k === "قبل" || k === "بعد")) {
      continue;
    }
    out[k] = v;
  }
  return out;
}

export async function canonicalAuditGet(
  request: Request,
  handle: VerifiedDurableSession,
): Promise<NextResponse> {
  const params = new URL(request.url).searchParams;
  const date = (key: string) => {
    const value = params.get(key);
    return value && DATE_PATTERN.test(value) ? value : null;
  };

  try {
    const payload = await runCanonicalReadSnapshot(
      handle,
      "audit.view",
      async (q, scope) => {
        const entries = await listAuditWith(q, {
          from: date("from"),
          to: date("to"),
          action: params.get("action") || null,
          actor: params.get("actor") || null,
          entity: params.get("entity") || null,
          entityId: params.get("entityId") || null,
          limit: Number(params.get("limit")) || 200,
        });
        const actors = await auditActorsWith(q);
        const projected = entries.map((entry) => ({
          ...entry,
          details: projectAuditDetails(
            entry.action,
            entry.entity ?? null,
            (entry.details ?? null) as Record<string, unknown> | null,
            scope,
          ),
        }));
        return { entries: projected, actors };
      },
      { errorPrefix: "CANONICAL_AUDIT_LOG", maxBytes: MAX_REPORT_BYTES },
    );
    return json(payload);
  } catch (error) {
    return routeFailure(error, "تعذّر تحميل سجل التدقيق.");
  }
}

// ─── /api/executive, /operations, /pulse ─────────────────────────────────────

export async function canonicalExecutiveGet(
  request: Request,
  handle: VerifiedDurableSession,
): Promise<NextResponse> {
  const today = clinicDateString(new Date(), CLINIC_TIME_ZONE);
  const params = new URL(request.url).searchParams;
  const requestedFrom = params.get("from") ?? "";
  const requestedTo = params.get("to") ?? "";
  const from = DATE_PATTERN.test(requestedFrom) ? requestedFrom : `${today.slice(0, 7)}-01`;
  const to = DATE_PATTERN.test(requestedTo) ? requestedTo : today;
  const wantsCsv = params.get("format") === "csv";

  try {
    const result = await runCanonicalReadSnapshot(
      handle,
      "read:executive.kpis",
      async (q, scope) => {
        const isOwner = scope.isProtectedOwner();
        const canFinancial = isOwner || scope.role !== "reception" && scope.granted("reports.financial.view");
        const canExpenses =
          isOwner
          || (canFinancial
            && (scope.granted("finance.expenses.view") || scope.granted("finance.profits.view")));
        const canPayables =
          isOwner
          || (canFinancial
            && (scope.granted("finance.suppliers.view") || scope.granted("finance.profits.view")));

        if (wantsCsv) {
          const canExport =
            isOwner || scope.granted("reports.export") || scope.granted("finance.export");
          if (!canExport || !canFinancial || !canExpenses || !canPayables) {
            throw new ReportRouteRefusal(
              403,
              "تصدير مؤشرات القيادة يتطلب صلاحية التصدير وكامل صلاحيات المؤشرات المالية.",
              "capability_not_granted",
            );
          }
        }

        let kpis;
        try {
          kpis = await executiveKpisWith(q, from, to);
        } catch (err) {
          if (err instanceof JournalReadIntegrityError) {
            throw new ReportRouteRefusal(
              409,
              JOURNAL_REVIEW_RESPONSE.message,
              "journal_review_required",
              JOURNAL_REVIEW_RESPONSE,
            );
          }
          throw err;
        }

        if (wantsCsv) {
          return { kind: "csv" as const, csv: executiveCsv(kpis) };
        }

        if (!canFinancial) {
          // Admitted via `finance.commissions.view-own` only: never expose clinic-wide revenue,
          // expenses, cash drawers, receivables, or supplier payables.
          let ownCommission: unknown = null;
          if (scope.granted("finance.commissions.view-own") && scope.clinicianPartyId !== null) {
            const filters = parseFilters(
              new URLSearchParams({
                preset: "custom",
                from,
                to,
                partyId: String(scope.clinicianPartyId),
              }),
              today,
            );
            ownCommission = await buildReportWith(q, "doctor-commission", filters);
          }
          return {
            kind: "json" as const,
            body: {
              from: kpis.from,
              to: kpis.to,
              baseCurrency: kpis.baseCurrency,
              operational: kpis.operational,
              occupancy: kpis.occupancy,
              ...(ownCommission !== null ? { ownCommission } : {}),
            },
          };
        }

        return {
          kind: "json" as const,
          body: {
            from: kpis.from,
            to: kpis.to,
            baseCurrency: kpis.baseCurrency,
            billingByCurrency: kpis.billingByCurrency,
            ...(canExpenses ? { expensesByCurrency: kpis.expensesByCurrency } : {}),
            cashMovements: kpis.cashMovements,
            receivableByCurrency: kpis.receivableByCurrency,
            ...(canPayables
              ? {
                  payableByCurrency: kpis.payableByCurrency,
                  payableLedgerByCurrency: kpis.payableLedgerByCurrency,
                  parties: kpis.parties,
                }
              : {}),
            operational: kpis.operational,
            occupancy: kpis.occupancy,
          },
        };
      },
      { errorPrefix: "CANONICAL_EXECUTIVE_KPIS", maxBytes: MAX_REPORT_BYTES },
    );

    if (result.kind === "csv") {
      return new NextResponse("\uFEFF" + result.csv, {
        headers: {
          ...NO_STORE,
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="${exportFileName("executive", from, to)}"`,
        },
      });
    }
    return json(result.body);
  } catch (error) {
    return routeFailure(error, "تعذّر تحميل مؤشرات القيادة.");
  }
}

export async function canonicalExecutiveOperationsGet(
  request: Request,
  handle: VerifiedDurableSession,
): Promise<NextResponse> {
  try {
    const overview = await runCanonicalReadSnapshot(
      handle,
      "finance.profits.view",
      async (q) => {
        const input = parseOperationalQuery(
          new URL(request.url).searchParams,
          new Date(),
          CLINIC_TIME_ZONE,
        );
        if (!input) {
          throw new ReportRouteRefusal(
            400,
            "اختر يومًا صحيحًا ومسار مراجعة صالحًا.",
            "invalid_operational_query",
          );
        }
        return readOperationalOverview(q, input, CLINIC_TIME_ZONE);
      },
      { errorPrefix: "CANONICAL_EXECUTIVE_OPERATIONS", maxBytes: MAX_REPORT_BYTES },
    );
    return json(overview);
  } catch (error) {
    return routeFailure(error, "تعذّر تحميل المراجعة التشغيلية.");
  }
}

export async function canonicalExecutivePulseGet(
  request: Request,
  handle: VerifiedDurableSession,
): Promise<NextResponse> {
  try {
    const pulse = await runCanonicalReadSnapshot(
      handle,
      "finance.profits.view",
      async (q, scope) => {
        const input = parsePulseQuery(
          new URL(request.url).searchParams,
          new Date(),
          CLINIC_TIME_ZONE,
        );
        if (!input) {
          throw new ReportRouteRefusal(
            400,
            "اختر مصدرًا ويومًا وصفحة صحيحة.",
            "invalid_pulse_query",
          );
        }
        return readLeadershipPulse(q, input, CLINIC_TIME_ZONE, {
          role: "admin",
          userId: scope.userId,
        });
      },
      { errorPrefix: "CANONICAL_EXECUTIVE_PULSE", maxBytes: MAX_REPORT_BYTES },
    );
    return json(pulse);
  } catch (error) {
    return routeFailure(error, "تعذّر التحقق من المصدر. العدد غير معروف؛ أعد المحاولة.", 503);
  }
}

// ─── /api/report ─────────────────────────────────────────────────────────────

export async function canonicalDayReportGet(
  request: Request,
  handle: VerifiedDurableSession,
): Promise<NextResponse> {
  const today = clinicDateString(new Date(), CLINIC_TIME_ZONE);
  const requested = new URL(request.url).searchParams.get("date") ?? today;
  const date = DATE_PATTERN.test(requested) ? requested : today;
  const next = addDays(date, 1);

  try {
    const payload = await runCanonicalReadSnapshot(
      handle,
      "reports.operational.view",
      async (q, scope) => {
        const settings = await getSettingsWith(q);
        const chairs = chairCount(settings);
        const plannedPartyId =
          scope.patientScope.kind === "own"
            ? scope.clinicianPartyId
            : null;
        const visits = await listVisitsByDateWith(q, date);
        const appointments = await listAppointmentsByDateWith(q, date, null);
        const nextDay = await listAppointmentsByDateWith(q, next, null);
        const lab = await labCountsWith(q, { mode: "workflow", today }, plannedPartyId);
        const plannedToday =
          scope.patientScope.kind === "none"
            ? { scheduledVisits: [], targetTodayItems: [] }
            : await todayPlannedVisitsWith(q, date, plannedPartyId);
        return {
          date,
          nextDate: next,
          report: dayReport(visits, appointments, new Date()),
          tomorrow: tomorrowLoad(
            nextDay,
            next,
            chairs,
            settings["clinic.day_start"],
            settings["clinic.day_end"],
          ),
          lab,
          chairs,
          plannedToday,
        };
      },
      { errorPrefix: "CANONICAL_DAY_REPORT", maxBytes: MAX_REPORT_BYTES },
    );
    return json(payload);
  } catch (error) {
    return routeFailure(error, "تعذّر تحميل التقرير.");
  }
}

// ─── /api/reports/daily-clinic ───────────────────────────────────────────────

function dailyClinicDiagnosticCode(error: unknown): string {
  if (error instanceof DailyClinicReportIntegrityError) {
    switch (error.message) {
      case "Invoice line plan currency conflict":
        return "INVOICE_LINE_PLAN_CURRENCY";
      case "Invoice/plan currency conflict":
        return "INVOICE_PLAN_CURRENCY";
      case "Unresolved or cross-patient agreement link":
        return "AGREEMENT_OWNERSHIP";
      case "Cross-patient invoice line source":
        return "INVOICE_LINE_OWNERSHIP";
      case "Historical document line count conflict":
        return "HISTORICAL_DOCUMENT_LINES";
      case "Historical document clinical ownership conflict":
        return "HISTORICAL_DOCUMENT_OWNERSHIP";
      default:
        return "REPORT_INTEGRITY";
    }
  }
  if (error instanceof DailyClinicExpenseIntegrityError) return "EXPENSE_INTEGRITY";
  if (error instanceof FinancialCurrencyIntegrityError) return "FINANCIAL_CURRENCY_INTEGRITY";
  if (error instanceof ReclassificationProofError) return "RECLASSIFICATION_PROOF";
  return "UNEXPECTED_FAILURE";
}

export async function canonicalDailyClinicReportGet(
  request: Request,
  handle: VerifiedDurableSession,
): Promise<NextResponse> {
  const dates = new URL(request.url).searchParams.getAll("date");
  const date = dates.length === 0 ? getDailyClinicReportToday() : dates[0];

  try {
    const payload = await runCanonicalReadSnapshot(
      handle,
      "reports.operational.view",
      async (q, scope) => {
        if (!scope.isProtectedOwner() && scope.patientScope.kind !== "all") {
          throw new ReportRouteRefusal(
            403,
            "كشف إقفال اليوم على مستوى العيادة يتطلب نطاق مرضى شاملًا.",
            "patient_scope_required",
          );
        }
        if (dates.length > 1 || !isDailyClinicReportDate(date)) {
          throw new ReportRouteRefusal(
            400,
            "اختر تاريخًا صحيحًا بصيغة YYYY-MM-DD.",
            "invalid_daily_clinic_date",
          );
        }
        const source = await loadDailyClinicReportSource(q, date, CLINIC_TIME_ZONE);
        const full = buildDailyClinicReport(source);
        const isOwner = scope.isProtectedOwner();
        const canFinancial = isOwner || scope.role !== "reception" && scope.granted("reports.financial.view");
        const canExpenses =
          isOwner || (canFinancial && scope.granted("finance.expenses.view"));

        if (canFinancial && canExpenses) {
          return full;
        }
        if (canFinancial) {
          const { expenses: _expenses, ...withoutExpenses } = full;
          return withoutExpenses;
        }

        // Operational-only view (`reports.operational.view` without `reports.financial.view`):
        // omit revenue, agreements, accounts, receipts, invoices, expenses, and money totals.
        return {
          date: full.date,
          clinicTimeZone: full.clinicTimeZone,
          generatedAt: full.generatedAt,
          selectedDayCutoff: full.selectedDayCutoff,
          basis: full.basis,
          attendees: full.attendees.map((a) => ({
            key: a.key,
            patientId: a.patientId,
            patientNumber: a.patientNumber,
            patientName: a.patientName,
            visitIds: a.visitIds,
            visitsCount: a.visitsCount,
            signedVisitsCount: a.signedVisitsCount,
            pendingVisitsCount: a.pendingVisitsCount,
            lateSignedVisitsCount: a.lateSignedVisitsCount,
            workSummary: a.workSummary,
          })),
          work: full.work.map((w) => ({
            key: w.key,
            patientKey: w.patientKey,
            patientName: w.patientName,
            visitId: w.visitId,
            sourceType: w.sourceType,
            sourceId: w.sourceId,
            signedAt: w.signedAt,
            description: w.description,
            quantity: w.quantity,
            toothCode: w.toothCode,
            doctorName: w.doctorName,
            agreementId: w.agreementId,
            classification: w.classification,
          })),
          totals: {
            attendeesCount: full.totals.attendeesCount,
            visitsCount: full.totals.visitsCount,
            signedVisitsCount: full.totals.signedVisitsCount,
            pendingVisitsCount: full.totals.pendingVisitsCount,
            lateSignedVisitsCount: full.totals.lateSignedVisitsCount,
          },
          warnings: full.warnings,
        };
      },
      { errorPrefix: "CANONICAL_DAILY_CLINIC_REPORT", maxBytes: MAX_REPORT_BYTES },
    );
    return NextResponse.json(payload, { headers: DAILY_CLINIC_HEADERS });
  } catch (error) {
    if (error instanceof ReportRouteRefusal) {
      return NextResponse.json(
        { message: error.message, code: error.code },
        { status: error.status, headers: DAILY_CLINIC_HEADERS },
      );
    }
    const refusal = staffAdmissionRefusal(error);
    if (refusal) {
      return NextResponse.json(
        { message: refusal.message, code: refusal.code },
        { status: refusal.status, headers: DAILY_CLINIC_HEADERS },
      );
    }
    console.error("[daily-clinic-report]", dailyClinicDiagnosticCode(error));
    return NextResponse.json(
      { message: "تعذّر إعداد كشف إقفال اليوم. أعد المحاولة." },
      { status: 500, headers: DAILY_CLINIC_HEADERS },
    );
  }
}

// ─── Unified report sub-capability policy (/api/reports & /api/reports/saved) ─

const OPERATIONAL_SUBREPORTS = new Set<string>([
  "visits",
  "appointments",
  "recall",
  "appointment-performance",
  "chair-utilization",
  "recall-intelligence",
  "unscheduled-treatment",
  "internal-referrals",
  "chair-flow",
  "provider-utilization",
  "new-patient-intelligence",
  "patients",
  "ortho-duplicate-adjustments",
]);

function canAccessCanonicalUnifiedReport(
  report: string,
  hasCap: (cap: StaffCapability) => boolean,
  isOwner: boolean,
): boolean {
  if (!isKnownUnifiedReport(report)) return false;
  if (isOwner) return true;
  if (report === "options") {
    return hasCap("reports.financial.view") || hasCap("reports.operational.view");
  }
  if (report === "doctor-commission" || report === "commission-detail") {
    return (
      hasCap("reports.financial.view")
      && (hasCap("finance.commissions.view-all") || hasCap("finance.commissions.view-own"))
    );
  }
  if (isDisbursementReport(report)) return hasCap("reports.financial.view") && hasCap("finance.expenses.view");
  if (report === "suppliers") {
    return hasCap("reports.financial.view") && hasCap("finance.suppliers.view");
  }
  if (report === "inventory") {
    return (
      (hasCap("reports.operational.view") || hasCap("reports.financial.view"))
      && hasCap("inventory.costs.view")
    );
  }
  if (report === "lab" || report === "lab-intelligence") {
    return (
      hasCap("reports.financial.view")
      && (hasCap("finance.suppliers.view") || hasCap("finance.cost-prices.view"))
    );
  }
  if (
    report === "daily"
    || report === "monthly"
    || report === "annual"
    || report === "practice-overview"
    || report === "practice-trends"
  ) {
    return (
      hasCap("reports.financial.view")
      && (hasCap("finance.expenses.view") || hasCap("finance.profits.view"))
    );
  }
  if (report === "patient-statement") {
    return hasCap("reports.financial.view") || hasCap("finance.patient-ledger.view");
  }
  if (OPERATIONAL_SUBREPORTS.has(report)) {
    return hasCap("reports.operational.view");
  }
  return hasCap("reports.financial.view");
}

function canonicalTemplates(
  hasCap: (cap: StaffCapability) => boolean,
  isOwner: boolean,
): ReportTemplate[] {
  return REPORT_TEMPLATES.filter((t) => canAccessCanonicalUnifiedReport(t.reportId, hasCap, isOwner));
}

const ALL_REPORT_GATE_CAPS = [
  "reports.operational.view",
  "reports.financial.view",
  "finance.commissions.view-all",
  "finance.commissions.view-own",
  "finance.suppliers.view",
  "finance.expenses.view",
  "finance.profits.view",
  "finance.cost-prices.view",
  "finance.patient-ledger.view",
  "inventory.costs.view",
] as const satisfies readonly StaffCapability[];

// ─── /api/reports ────────────────────────────────────────────────────────────

export async function readCanonicalUnifiedReport(handle: VerifiedDurableSession, params: URLSearchParams, print = false) {
  const report = params.get("report") ?? "daily";
  return runCanonicalReadSnapshot(
      handle,
      "read:reports.unified",
      async (q, scope) => {
        if (!isKnownUnifiedReport(report)) {
          throw new ReportRouteRefusal(400, "نوع تقرير غير معروف.", "unknown_report_type");
        }
        const isOwner = scope.isProtectedOwner();
        const hasCap = (cap: StaffCapability) => isOwner || scope.granted(cap);

        if (!isOwner && scope.role === "reception" && (!canAccessUnifiedReport("reception", report) || (print && report === "patient-statement"))) {
          throw new ReportRouteRefusal(403, "لا يتاح تقرير المركز المالي لهذا الحساب.", "capability_not_granted");
        }
        if (print && !(hasCap("reports.export") || hasCap("finance.export"))) {
          throw new ReportRouteRefusal(403, "طباعة التقرير تتطلب صلاحية التصدير.", "capability_not_granted");
        }
        if (!canAccessCanonicalUnifiedReport(report, hasCap, isOwner)) {
          throw new ReportRouteRefusal(
            403,
            "ليس لديك صلاحية الاطلاع على هذا التقرير.",
            "capability_not_granted",
          );
        }

        if (report === "options") {
          return { kind: "options" as const, data: await reportOptionsWith(q) };
        }

        try {
          validateCustomReportRange(params);

          const effectiveParams = new URLSearchParams(params);
          // Enforce clinician scoping when the viewer holds `finance.commissions.view-own` without `view-all`.
          if (
            (report === "doctor-commission" || report === "commission-detail")
            && !isOwner
            && !scope.granted("finance.commissions.view-all")
          ) {
            if (scope.clinicianPartyId === null) {
              throw new ReportRouteRefusal(
                403,
                "عمولات الطبيب الشخصية تتطلب ربط الحساب بجهة طبيب فاعلة.",
                "capability_not_granted",
              );
            }
            effectiveParams.set("partyId", String(scope.clinicianPartyId));
          }

          // Enforce patient scope on single-patient statement and clinic-wide patient/operational reports.
          if (report === "patient-statement") {
            const pid = Number(effectiveParams.get("patientId"));
            if (Number.isInteger(pid) && pid > 0 && !isOwner) {
              if (scope.patientScope.kind === "none") {
                throw new ReportRouteRefusal(404, "ملف المريض غير موجود.", "patient_not_found");
              }
              const exists = await getPatientWith(q, pid);
              if (!exists) {
                throw new ReportRouteRefusal(404, "ملف المريض غير موجود.", "patient_not_found");
              }
              if (scope.patientScope.kind === "own") {
                const inScope = await patientInDoctorScopeWith(
                  q,
                  scope.patientScope.clinicianPartyId,
                  pid,
                );
                if (!inScope) {
                  throw new ReportRouteRefusal(404, "ملف المريض غير موجود.", "patient_not_found");
                }
              }
            }
          } else if (
            !isOwner
            && scope.patientScope.kind !== "all"
            && (OPERATIONAL_SUBREPORTS.has(report)
              || report === "treatment-plans"
              || report === "plan-intelligence")
          ) {
            throw new ReportRouteRefusal(
              403,
              "التقارير الشاملة على مستوى المركز تتطلب نطاق مرضى شاملًا.",
              "patient_scope_required",
            );
          }

          const filters = parseFilters(effectiveParams, await dbTodayISOWith(q));
          const result = await buildReportWith(q, report, filters);
          return {
            kind: "report" as const,
            settings: print ? await getSettingsWith(q) : null,
            data: {
              result,
              generatedAt: new Date().toISOString(),
              generatedBy: scope.username,
              clinicTimeZone: CLINIC_TIME_ZONE,
            },
          };
        } catch (err) {
          if (err instanceof ReportInputError) {
            throw new ReportRouteRefusal(400, err.message, "invalid_report_input");
          }
          throw err;
        }
      },
      { errorPrefix: "CANONICAL_UNIFIED_REPORTS", maxBytes: MAX_REPORT_BYTES },
    );

}

export async function canonicalUnifiedReportsGet(
  request: Request,
  handle: VerifiedDurableSession,
): Promise<NextResponse> {
  try {
    const payload = await readCanonicalUnifiedReport(handle, new URL(request.url).searchParams);
    return json(payload.data);
  } catch (error) {
    return routeFailure(error, "تعذّر إعداد التقرير. أعد المحاولة.");
  }
}

// ─── /api/reports/saved ──────────────────────────────────────────────────────

function positiveId(value: unknown): number | null {
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : null;
}

export async function canonicalSavedReportsGet(
  handle: VerifiedDurableSession,
): Promise<NextResponse> {
  try {
    const payload = await runCanonicalReadSnapshot(
      handle,
      "read:reports.saved",
      async (q, scope) => {
        const isOwner = scope.isProtectedOwner();
        const hasCap = (cap: StaffCapability) => isOwner || scope.granted(cap);
        const saved = await listSavedReportsWith(q, scope.username);
        return {
          saved: saved.filter((item) =>
            canAccessCanonicalUnifiedReport(item.reportId, hasCap, isOwner),
          ),
          templates: canonicalTemplates(hasCap, isOwner),
          canShare: isOwner,
        };
      },
      { errorPrefix: "CANONICAL_SAVED_REPORTS", maxBytes: MAX_REPORT_BYTES },
    );
    return json(payload);
  } catch (error) {
    return routeFailure(error, "تعذّر تحميل التقارير المحفوظة.");
  }
}

export async function canonicalSavedReportsPost(
  request: Request,
  handle: VerifiedDurableSession,
): Promise<NextResponse> {
  let body: Record<string, unknown>;
  try {
    const raw = await readJsonBody<unknown>(request, JSON_BODY_LIMIT_BYTES);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return json({ message: "طلب غير صالح." }, 400);
    }
    body = raw as Record<string, unknown>;
  } catch (error) {
    return bodyErrorResponse(error) ?? json({ message: "طلب غير صالح." }, 400);
  }

  try {
    const saved = await withStaffOperation(
      getPool(),
      handle,
      "reports.operational.view",
      async (client, op) => {
        const identity = await staffOperationIdentity(client, op, "reports.operational.view");
        const isOwner = await staffOperationIsProtectedOwner(client, op, "reports.operational.view");
        const granted = await staffOperationCapabilities(
          client,
          op,
          "reports.operational.view",
          ALL_REPORT_GATE_CAPS,
        );
        const hasCap = (cap: StaffCapability) =>
          isOwner || (granted as ReadonlySet<string>).has(cap);

        if (body.duplicateOf !== undefined) {
          const sourceId = positiveId(body.duplicateOf);
          if (!sourceId) {
            throw new ReportRouteRefusal(400, "معرّف التقرير غير صالح.", "invalid_saved_report_id");
          }
          const source = await getVisibleSavedReportWith(client, identity.username, sourceId);
          if (
            !source
            || !canAccessCanonicalUnifiedReport(source.reportId, hasCap, isOwner)
          ) {
            throw new ReportRouteRefusal(404, "التقرير المحفوظ غير موجود.", "saved_report_not_found");
          }
          const name =
            body.name === undefined
              ? await availableCopyNameWith(client, identity.username, source.name)
              : normalizeSavedReportName(body.name);
          return createSavedReportOn(client, {
            ownerUsername: identity.username,
            name,
            reportId: source.reportId,
            sectionId: source.sectionId,
            queryString: source.queryString,
          });
        }

        const name = normalizeSavedReportName(body.name);
        const sectionId = normalizeReportSection(body.sectionId);
        const normalized = normalizeSavedReportQuery(body.reportId, body.queryString);
        if (
          !isKnownUnifiedReport(normalized.reportId)
          || !canAccessCanonicalUnifiedReport(normalized.reportId, hasCap, isOwner)
        ) {
          throw new ReportRouteRefusal(
            403,
            "ليس لديك صلاحية حفظ هذا التقرير.",
            "capability_not_granted",
          );
        }
        if (body.isShared === true && !isOwner) {
          throw new ReportRouteRefusal(
            403,
            "مشاركة التقارير مع الطاقم للمالك فقط.",
            "owner_operation_required",
          );
        }
        return createSavedReportOn(client, {
          ownerUsername: identity.username,
          name,
          reportId: normalized.reportId,
          sectionId,
          queryString: normalized.queryString,
          isFavorite: body.isFavorite === true,
          isShared: body.isShared === true,
        });
      },
    );
    return json({ saved }, 201);
  } catch (error) {
    if (error instanceof SavedReportInputError) {
      return json({ message: error.message }, 400);
    }
    return routeFailure(error, "تعذّر حفظ التقرير.");
  }
}

export async function canonicalSavedReportsPatch(
  request: Request,
  handle: VerifiedDurableSession,
): Promise<NextResponse> {
  let body: Record<string, unknown>;
  try {
    const raw = await readJsonBody<unknown>(request, JSON_BODY_LIMIT_BYTES);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return json({ message: "طلب غير صالح." }, 400);
    }
    body = raw as Record<string, unknown>;
  } catch (error) {
    return bodyErrorResponse(error) ?? json({ message: "طلب غير صالح." }, 400);
  }

  try {
    const saved = await withStaffOperation(
      getPool(),
      handle,
      "reports.operational.view",
      async (client, op) => {
        const id = positiveId(body.id);
        if (!id) {
          throw new ReportRouteRefusal(400, "معرّف التقرير غير صالح.", "invalid_saved_report_id");
        }
        const identity = await staffOperationIdentity(client, op, "reports.operational.view");
        const isOwner = await staffOperationIsProtectedOwner(client, op, "reports.operational.view");
        const granted = await staffOperationCapabilities(
          client,
          op,
          "reports.operational.view",
          ALL_REPORT_GATE_CAPS,
        );
        const hasCap = (cap: StaffCapability) =>
          isOwner || (granted as ReadonlySet<string>).has(cap);

        const isShared = typeof body.isShared === "boolean" ? body.isShared : undefined;
        if (isShared !== undefined && !isOwner) {
          throw new ReportRouteRefusal(
            403,
            "مشاركة التقارير مع الطاقم للمالك فقط.",
            "owner_operation_required",
          );
        }

        let view:
          | { reportId: UnifiedReportId; sectionId: ReportSectionId; queryString: string }
          | undefined;
        if (body.queryString !== undefined) {
          const normalized = normalizeSavedReportQuery(body.reportId, body.queryString);
          if (!canAccessCanonicalUnifiedReport(normalized.reportId, hasCap, isOwner)) {
            throw new ReportRouteRefusal(
              403,
              "ليس لديك صلاحية حفظ هذا التقرير.",
              "capability_not_granted",
            );
          }
          view = {
            reportId: normalized.reportId,
            sectionId: normalizeReportSection(body.sectionId),
            queryString: normalized.queryString,
          };
        }

        const updated = await updateSavedReportOn(client, {
          ownerUsername: identity.username,
          id,
          name: body.name === undefined ? undefined : String(body.name),
          isFavorite: typeof body.isFavorite === "boolean" ? body.isFavorite : undefined,
          isShared,
          view,
        });
        if (!updated) {
          throw new ReportRouteRefusal(404, "التقرير المحفوظ غير موجود.", "saved_report_not_found");
        }
        return updated;
      },
    );
    return json({ saved });
  } catch (error) {
    if (error instanceof SavedReportInputError) {
      return json({ message: error.message }, 400);
    }
    return routeFailure(error, "تعذّر تعديل التقرير المحفوظ.");
  }
}

export async function canonicalSavedReportsDelete(
  request: Request,
  handle: VerifiedDurableSession,
): Promise<NextResponse> {
  try {
    await withStaffOperation(
      getPool(),
      handle,
      "reports.operational.view",
      async (client, op) => {
        const id = positiveId(new URL(request.url).searchParams.get("id"));
        if (!id) {
          throw new ReportRouteRefusal(400, "معرّف التقرير غير صالح.", "invalid_saved_report_id");
        }
        const identity = await staffOperationIdentity(client, op, "reports.operational.view");
        const removed = await deleteSavedReportOn(client, identity.username, id);
        if (!removed) {
          throw new ReportRouteRefusal(404, "التقرير المحفوظ غير موجود.", "saved_report_not_found");
        }
      },
    );
    return json({ ok: true });
  } catch (error) {
    return routeFailure(error, "تعذّر حذف التقرير المحفوظ.");
  }
}
