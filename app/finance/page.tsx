"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CLINIC_BASE_CURRENCY, isCurrency, type Currency } from "@/lib/money";
import { useClinicName, useClinicToday, useSetting } from "@/components/SettingsProvider";
import { useSession } from "@/components/SessionProvider";
import { canHandleMoney, canViewFinancialReports, isAdmin } from "@/lib/roles";
import { expectedInBox, type ExpenseCategory } from "@/lib/expenses";
import { friendlyDateLong } from "@/lib/reminders";
import { clinicDateString } from "@/lib/schedule";
import { PageHeader } from "@/components/PageHeader";
import { financeLinks } from "@/components/financeLinks";
import { FinanceNavigation } from "@/components/FinanceNavigation";
import { CollectPaymentModal } from "@/components/CollectPaymentModal";
import { LabReconciliationModal } from "@/components/LabReconciliationModal";
import { CaseProfitabilityModal } from "@/components/CaseProfitabilityModal";
import { ReceptionShift } from "./ReceptionShift";

import { FinanceKpis, type FinanceTab, type ShiftReadState } from "@/components/finance/FinanceKpis";
import { QuickCollectModal } from "@/components/finance/QuickCollectModal";
import {
  CashShiftTab,
  type ShiftData,
  type PaymentItem,
  type ExpenseItem,
  type PartyItem,
} from "@/components/finance/CashShiftTab";
import {
  ReceivablesLabsTab,
  type DebtPatientRow,
  type LabSummaryRow,
} from "@/components/finance/ReceivablesLabsTab";
import {
  CommissionsProfitabilityTab,
  type CommissionRowItem,
} from "@/components/finance/CommissionsProfitabilityTab";
import { AccountingReportsTab } from "@/components/finance/AccountingReportsTab";
import type { LabDeliveryRisk } from "@/lib/lab-reconciliation";
import { CLINIC_ZONE_FALLBACK } from "@/lib/clinicZone";
import { financeAccessFor } from "@/lib/finance-permissions";
import { useLabBalanceOverview } from "@/components/finance/useLabBalanceOverview";

interface Feed {
  /** Resolved server zone; optional for compatibility with an older shift feed. */
  clinicTimeZone?: string;
  open: ShiftData | null;
  totals: { byCurrency: Record<Currency, number>; baseTotalMinor: number; paymentCount: number };
  expenseTotals: {
    byCategory: Record<ExpenseCategory, number>;
    byCurrency: Record<Currency, number>;
    baseTotalMinor: number;
    count: number;
  };
  payments: PaymentItem[];
  /** Separate display-only metadata; canonical payments/totals remain unchanged. */
  receiptProvenance?: unknown;
  expenses: ExpenseItem[];
  recent: ShiftData[];
  /** (P1-3) الدرج بالقاعدة الواحدة — نقدٌ فقط؛ التحويل لا يدخل المتوقَّع. */
  drawer?: { expected: Record<Currency, number> } | null;
}

interface PlansSummary {
  activePlansCount: number;
  overdueCount: number;
}

interface LabReconciliationOverview {
  labs: LabSummaryRow[];
  risks: LabDeliveryRisk[];
  totalRisksCount: number;
}

interface CommissionsData {
  rows: CommissionRowItem[];
  totals: {
    totalDueMinor: number;
    totalEarnedMinor: number;
    totalAccruedMinor: number;
    totalPaidMinor: number;
  };
  isPersonalOnly: boolean;
}

interface AccountBalanceItem {
  code: string;
  name: string;
  kind: "asset" | "liability" | "equity" | "revenue" | "expense";
  /** (TD-REG-028) عملة الرصيد. */
  currency: Currency;
  debitMinor: number;
  creditMinor: number;
}

interface AccountingData {
  balances: AccountBalanceItem[];
  cumulativeBalances: AccountBalanceItem[];
  to: string;
  entryCount: number;
}

interface CollectInvoiceTarget {
  id: number;
  invoiceNumber: string;
  totalMinor: number;
  discountMinor: number;
  baseCurrency?: Currency;
  status?: string;
}

interface CollectPlanTarget {
  id: number;
  title: string;
  baseCurrency?: Currency;
  status?: string;
}

interface SelectedCollectPatient {
  id: number;
  name: string;
  dueMinor?: number;
  currency?: Currency;
  invoices?: CollectInvoiceTarget[];
  plans?: CollectPlanTarget[];
  presetInvoice?: { id: number; baseCurrency: Currency } | null;
}

export default function FinancePage() {
  const session = useSession();
  if (session?.role === "reception") {
    return <ReceptionShift />;
  }
  return <FullFinancePage />;
}

function FullFinancePage() {
  const session = useSession();
  const principalKey = `${session?.username ?? ""}:${session?.role ?? ""}`;
  const admin = isAdmin(session?.role);
  /* (P2-1) المحاسب يقرأ الدفاتر والميزان كالمدير — ولا يقبض ولا يصرف. */
  const financeReader = canViewFinancialReports(session?.role);
  const readOnlyMoney = !canHandleMoney(session?.role);
  const access = financeAccessFor(session?.role, session?.permissions?.financeAccess);
  const canCollect = !readOnlyMoney && (session?.role !== "cashier" || access.collectPayments);
  const canExpense = !readOnlyMoney && (session?.role !== "cashier" || access.createExpenses);
  const canShift = !readOnlyMoney && (session?.role !== "cashier" || access.operateShift);
  const canReconcile = admin;
  const labAuthorityKey = admin && session?.username.trim()
    ? JSON.stringify([session.username, session.role, session.permissions ?? null]) : null;
  const { state: labBalanceState, reload: reloadLabBalances } = useLabBalanceOverview(labAuthorityKey);
  const canSeeCommissions = session?.role !== "cashier" && (session?.role !== "accountant" || access.viewCommissions);
  const canSeeReports = financeReader && (session?.role !== "accountant" || access.viewReports);
  const clinicName = useClinicName();
  const clinicPhone = useSetting("clinic.phone");
  // (TD-05) الأساس دستوري من الكود.
  const base: Currency = CLINIC_BASE_CURRENCY;
  const today = useClinicToday();

  // التبويب النشط
  const [activeTab, setActiveTab] = useState<FinanceTab>("cash");

  // البيانات المالية الرئيسية
  const [feed, setFeed] = useState<Feed | null>(null);
  const [storedShiftReadState, setShiftReadState] = useState<ShiftReadState>("loading");
  const [readPrincipal, setReadPrincipal] = useState(principalKey);
  const [feedPrincipal, setFeedPrincipal] = useState<string | null>(null);
  const shiftReadState = readPrincipal === principalKey ? storedShiftReadState : "loading";
  const [shiftReadError, setShiftReadError] = useState<string | null>(null);
  // A newer read invalidates the old snapshot immediately, before React renders.
  const financeRequest = useRef({ id: 0, shiftReady: false, shiftContext: "" });
  const [parties, setParties] = useState<PartyItem[]>([]);
  const [debtRows, setDebtRows] = useState<DebtPatientRow[]>([]);
  const [plansStats, setPlansStats] = useState<PlansSummary>({ activePlansCount: 0, overdueCount: 0 });
  const [storedLabOverview, setLabOverview] = useState<{ principal: string; data: LabReconciliationOverview } | null>(null);
  const labOverview = canReconcile && storedLabOverview?.principal === principalKey ? storedLabOverview.data : null;
  const [commissionsData, setCommissionsData] = useState<CommissionsData | null>(null);
  const [commissionsError, setCommissionsError] = useState<string | null>(null);
  const [accountingData, setAccountingData] = useState<AccountingData | null>(null);
  const [accountingReadState, setAccountingReadState] = useState<"loading" | "ready" | "error">("loading");
  const [accountingError, setAccountingError] = useState<string | null>(null);

  // حالات التحميل والعمليات
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // النوافذ المنبثقة التفاعلية
  const [isQuickCollectOpen, setIsQuickCollectOpen] = useState(false);
  const [selectedCollectPatient, setSelectedCollectPatient] = useState<SelectedCollectPatient | null>(null);
  const [isLabReconcileOpen, setIsLabReconcileOpen] = useState(false);
  const [selectedLabPartyId, setSelectedLabPartyId] = useState<number | null>(null);
  const [isProfitabilityOpen, setIsProfitabilityOpen] = useState(false);

  // سندات تم إصدارها للتو
  const [lastVoucherId, setLastVoucherId] = useState<number | null>(null);
  const [lastReceiptId, setLastReceiptId] = useState<number | null>(null);

  // حالات الفتح السريع في تبويب الصندوق
  const [spending, setSpending] = useState(false);
  const [closing, setClosing] = useState(false);

  // تحميل كافة البيانات المالية بالتوازي
  const load = useCallback(async () => {
    const requestId = ++financeRequest.current.id;
    void reloadLabBalances();
    setLabOverview(null);
    financeRequest.current.shiftReady = false;
    setShiftReadState("loading");
    setReadPrincipal(principalKey);
    setShiftReadError(null);
    let accountingReadFinished = !canSeeReports;
    // Also discard prior figures when report access is absent; that state is
    // hidden by the existing effective permission, never presented as empty books.
    setAccountingReadState("loading");
    setAccountingError(null);
    setAccountingData(null);
    setLoading(true);
    try {
      const promises: Promise<Response>[] = [
        fetch("/api/shifts", { cache: "no-store" }),
        fetch("/api/parties", { cache: "no-store" }),
        fetch("/api/finance/debts", { cache: "no-store" }),
        fetch("/api/plans", { cache: "no-store" }),
        canReconcile ? fetch("/api/finance/lab-reconciliation", { cache: "no-store" }) : Promise.resolve(new Response(null, { status: 204 })),
        canSeeCommissions ? fetch("/api/finance/commissions", { cache: "no-store" }) : Promise.resolve(new Response(null, { status: 204 })),
      ];

      // إذا كان المستخدم مديراً، جلب ملخص اليومية المحاسبية وميزان المراجعة
      if (canSeeReports) {
        promises.push(fetch("/api/accounting", { cache: "no-store" }));
      }

      const results = await Promise.allSettled(promises);
      if (requestId !== financeRequest.current.id) return;

      const [shiftsRes, partiesRes, debtsRes, plansRes, labReconcileRes, commissionsRes, accountingRes] =
        results;

      // These two read contracts share one request generation, but decode
      // independently: a pending/failed body must not block the other status.
      await Promise.all([
        (async () => {
          // Only a successful, explicit null means closed. Read failures never
          // promote the previous snapshot back to an actionable current shift.
          try {
            if (shiftsRes.status === "rejected") throw shiftsRes.reason;
            const shiftPayload = await shiftsRes.value.json();
            if (!shiftsRes.value.ok) throw new Error(shiftPayload?.message ?? "تعذّر تحميل بيانات الصندوق.");
            if (!shiftPayload || !(shiftPayload.open === null || (
              typeof shiftPayload.open?.id === "number" && shiftPayload.open.status === "open"
            ))) throw new Error("تعذّر التحقق من حالة الوردية.");
            if (requestId !== financeRequest.current.id) return;
            const context = `${principalKey}:${shiftPayload.open?.id ?? "closed"}`;
            if (financeRequest.current.shiftContext && financeRequest.current.shiftContext !== context) {
              setSpending(false);
              setClosing(false);
              setIsQuickCollectOpen(false);
              setSelectedCollectPatient(null);
              setIsLabReconcileOpen(false);
            }
            financeRequest.current.shiftContext = context;
            setFeed(shiftPayload as Feed);
            setFeedPrincipal(principalKey);
            financeRequest.current.shiftReady = true;
            setShiftReadState("ready");
          } catch (err) {
            if (requestId !== financeRequest.current.id) return;
            setShiftReadError(err instanceof Error ? err.message : "تعذّر تحميل بيانات الصندوق.");
            setShiftReadState("error");
          }
        })(),
        (async () => {
          // Keep the accounting read independent from the cash request outcome.
          // Missing/error history must never become an empty or stale balance sheet.
          if (canSeeReports) {
            try {
              if (!accountingRes || accountingRes.status !== "fulfilled") throw new Error("تعذّر تحميل الدفاتر المحاسبية.");
              const accPayload = await accountingRes.value.json().catch(() => null);
              if (!accountingRes.value.ok) throw new Error(accPayload?.message ?? "تعذّر تحميل الدفاتر المحاسبية.");
              if (!Array.isArray(accPayload?.balances) || !Array.isArray(accPayload?.cumulativeBalances)
                || typeof accPayload?.to !== "string" || !Number.isInteger(accPayload?.entryCount)) {
                throw new Error("تعذّر قراءة بيانات الدفاتر المحاسبية.");
              }
              if (requestId === financeRequest.current.id) {
                setAccountingData({
                  balances: accPayload.balances,
                  cumulativeBalances: accPayload.cumulativeBalances,
                  to: accPayload.to,
                  entryCount: accPayload.entryCount,
                });
                setAccountingReadState("ready");
                setAccountingError(null);
              }
            } catch (accountingReadError) {
              if (requestId === financeRequest.current.id) {
                setAccountingData(null);
                setAccountingReadState("error");
                setAccountingError(accountingReadError instanceof Error ? accountingReadError.message : "تعذّر تحميل الدفاتر المحاسبية.");
              }
            } finally {
              accountingReadFinished = true;
            }
          }
        })(),
      ]);
      if (requestId !== financeRequest.current.id) return;

      // ٢. جهات التعامل والموردين
      if (partiesRes.status === "fulfilled" && partiesRes.value.ok) {
        setParties(await partiesRes.value.json());
      }

      // ٣. ديون المرضى
      if (debtsRes.status === "fulfilled" && debtsRes.value.ok) {
        const debtPayload = await debtsRes.value.json();
        setDebtRows(debtPayload.rows || []);
      }

      // ٤. خطط الأقساط العلاجية
      if (plansRes.status === "fulfilled" && plansRes.value.ok) {
        const plansPayload = await plansRes.value.json();
        const plans: { status: string; approvedAgreement?: { available: boolean }; progress?: { overdueMinor: number } }[] =
          plansPayload.plans || [];
        const active = plans.filter((p) => p.status === "active");
        const overdue = active.filter((p) => p.approvedAgreement?.available !== false && (p.progress?.overdueMinor || 0) > 0);
        setPlansStats({ activePlansCount: active.length, overdueCount: overdue.length });
      }

      // ٥. تسويات معامل الأسنان ومخاطر التسليم
      if (canReconcile && labReconcileRes.status === "fulfilled" && labReconcileRes.value.ok) {
        const clinicalPayload = await labReconcileRes.value.json();
        if (requestId !== financeRequest.current.id) return;
        if (Array.isArray(clinicalPayload?.labs) && Array.isArray(clinicalPayload?.risks)) {
          setLabOverview({ principal: principalKey, data: clinicalPayload });
        }
      }

      // ٦. عمولات الأطباء (مع مراعاة الصلاحيات)
      if (canSeeCommissions && commissionsRes.status === "fulfilled" && commissionsRes.value.ok) {
        const commPayload = await commissionsRes.value.json();
        setCommissionsData({
          rows: commPayload.rows || [],
          totals: commPayload.totals || {
            totalDueMinor: 0,
            totalEarnedMinor: 0,
            totalAccruedMinor: 0,
            totalPaidMinor: 0,
          },
          isPersonalOnly: Boolean(commPayload.isPersonalOnly),
        });
        setCommissionsError(null);
      } else if (commissionsRes.status === "fulfilled" && commissionsRes.value.status === 403) {
        setCommissionsError("الاطلاع على كشف عمولات الأطباء محجوز للمدير أو الطبيب المصرح له.");
      }

      setError(null);
    } catch (err) {
      if (requestId !== financeRequest.current.id) return;
      if (!accountingReadFinished) {
        setAccountingReadState("error");
        setAccountingError("تعذّر تحميل الدفاتر المحاسبية.");
      }
      setError(err instanceof Error ? err.message : "تعذّر تحميل البيانات المالية.");
      if (!financeRequest.current.shiftReady) setShiftReadState("error");
    } finally {
      if (requestId === financeRequest.current.id) setLoading(false);
    }
  }, [canReconcile, canSeeCommissions, canSeeReports, principalKey, reloadLabBalances]);

  useEffect(() => {
    const request = financeRequest.current;
    void load();
    return () => { ++request.id; request.shiftReady = false; };
  }, [load]);

  // احتساب النقدية المتوقعة بالدرج
  const expected = useMemo(() => {
    if (!feed?.open) return null;
    if (feed.drawer) return feed.drawer.expected;
    return expectedInBox(feed.open.opening, feed.totals.byCurrency, feed.expenseTotals.byCurrency);
  }, [feed]);

  // إجمالي ديون المرضى — (P-01/D-1) داخل كل عملة على حدة، لا رقمٌ واحد يمزجها.
  const totalDebtsByCurrency = useMemo(() => {
    const totals: Record<Currency, number> = { YER: 0, SAR: 0, USD: 0 };
    for (const row of debtRows) {
      const currency = isCurrency(row.currency) ? row.currency : base;
      totals[currency] += row.dueMinor || 0;
    }
    return totals;
  }, [debtRows, base]);

  // عدد المدينين (مرضى لا صفوف عملات).
  const debtorsCount = useMemo(
    () => new Set(debtRows.map((row) => row.patientId)).size,
    [debtRows],
  );

  // فتح الوردية
  const handleOpenShift = useCallback(
    async (openingAmounts: Record<Currency, string>) => {
      if (busy || !financeRequest.current.shiftReady) return;
      setBusy(true);
      try {
        const res = await fetch("/api/shifts", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ opening: openingAmounts }),
        });
        const payload = await res.json().catch(() => null);
        if (!res.ok) {
          setError(payload?.message ?? "تعذّر فتح الوردية.");
          return;
        }
        setError(null);
        await load();
      } catch {
        setError("تعذّر الاتصال بالخادم.");
      } finally {
        setBusy(false);
      }
    },
    [busy, load]
  );

  // إغلاق الوردية
  const handleCloseShift = useCallback(
    async (countedAmounts: Record<Currency, string>, noteText: string, differenceReason: string) => {
      if (busy || !financeRequest.current.shiftReady || !feed?.open) return "failed" as const;
      setBusy(true);
      try {
        const res = await fetch("/api/shifts", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            id: feed.open.id, counted: countedAmounts, note: noteText,
            differenceReason: differenceReason.trim() || undefined,
          }),
        });
        const payload = await res.json().catch(() => null);
        if (!res.ok) {
          setError(payload?.message ?? "تعذّر إغلاق الوردية.");
          // (P1-3) الجرد أعمى: الفرق يُكشف بعد العدّ، ويُطلب سببه قبل الإقفال.
          return payload?.code === "difference_reason_required" ? "needs_reason" as const : "failed" as const;
        }
        setClosing(false);
        setError(null);
        await load();
        return "closed" as const;
      } catch {
        setError("تعذّر الاتصال بالخادم.");
        return "failed" as const;
      } finally {
        setBusy(false);
      }
    },
    [busy, feed, load]
  );

  // تسجيل سند صرف نثري
  const handleCreateExpense = useCallback(
    async (form: {
      category: ExpenseCategory;
      partyId: string;
      payee: string;
      amount: string;
      currency: Currency;
      note: string;
      prepayment?: boolean;
      prepaymentReason?: string;
    }) => {
      if (busy || !financeRequest.current.shiftReady) return;
      setBusy(true);
      try {
        const res = await fetch("/api/expenses", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(form),
        });
        const payload = await res.json().catch(() => null);
        if (!res.ok) {
          setError(payload?.message ?? "تعذّر تسجيل سند الصرف.");
          return;
        }
        setLastVoucherId((payload as { id: number }).id);
        setSpending(false);
        setError(null);
        await load();
        return (payload as { id: number }).id;
      } catch {
        setError("تعذّر الاتصال بالخادم.");
      } finally {
        setBusy(false);
      }
    },
    [busy, load]
  );

  // حذف سند صرف (للمدير مع التدقيق)
  const handleRemoveExpense = useCallback(
    async (voucherId: number, voucherNumber: string) => {
      if (busy || !financeRequest.current.shiftReady) return;
      if (
        !window.confirm(
          `تأكيد إبطال سند الصرف ${voucherNumber}؟\nلن يُمحى السجل التاريخي — يُسجَّل قيد معاكس يصافي حسابات الوردية، ويُوثَّق السبب في سجل التدقيق.`
        )
      ) {
        return;
      }
      setBusy(true);
      try {
        const res = await fetch(`/api/expenses?id=${voucherId}`, {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ reason: "إبطال من الصندوق المالي" }),
        });
        const payload = await res.json().catch(() => null);
        if (!res.ok) {
          setError(payload?.message ?? "تعذّر حذف السند.");
          return;
        }
        setError(null);
        await load();
      } catch {
        setError("تعذّر الاتصال بالخادم.");
      } finally {
        setBusy(false);
      }
    },
    [busy, load]
  );

  // فتح التحصيل السريع: الدين الأجنبي يجب أن يحمل هدف تسوية صريحًا.
  // لا نفتح SAR/USD كدفعة حرة؛ نحمل فواتير/خطط المريض بنفس العملة ونترك
  // الخادم على قاعدة fail-closed الحالية. إذا كانت هناك فاتورة مفتوحة واحدة
  // فقط نحددها مسبقًا، وإلا يختار المحصّل الهدف صراحةً داخل النافذة.
  const openCollectForPatient = useCallback(
    async (patient: { id: number; name: string; dueMinor?: number; currency?: Currency }) => {
      if (!financeRequest.current.shiftReady) return;
      const requestId = financeRequest.current.id;
      const currency = isCurrency(patient.currency) ? patient.currency : base;
      if (currency === base) {
        setSelectedCollectPatient({ ...patient, currency });
        return;
      }

      try {
        const response = await fetch(`/api/patients/${patient.id}/ledger`, { cache: "no-store" });
        const payload = await response.json().catch(() => null);
        if (!response.ok) {
          setError(payload?.message ?? "تعذّر تحميل أهداف تسوية المديونية.");
          return;
        }

        const rawInvoices = (Array.isArray(payload?.invoices) ? payload.invoices : []) as CollectInvoiceTarget[];
        const rawPlans = (Array.isArray(payload?.plans) ? payload.plans : []) as CollectPlanTarget[];
        const invoices = rawInvoices.filter(
          (invoice) => invoice.status === "open" && invoice.baseCurrency === currency,
        );
        const plans = rawPlans.filter(
          (plan) => plan.status === "active" && plan.baseCurrency === currency,
        );
        const presetInvoice = invoices.length === 1
          ? { id: invoices[0].id, baseCurrency: currency }
          : null;

        if (requestId !== financeRequest.current.id || !financeRequest.current.shiftReady) return;
        setError(null);
        setSelectedCollectPatient({
          ...patient,
          currency,
          invoices,
          plans,
          presetInvoice,
        });
      } catch {
        setError("تعذّر الاتصال بالخادم لتحميل هدف التسوية.");
      }
    },
    [base],
  );

  // إعادة تحميل عمولات الأطباء لفترة محددة
  const handleCommissionDateChange = useCallback(
    async (start: string, end: string) => {
      try {
        const res = await fetch(`/api/finance/commissions?from=${start}&to=${end}`, {
          cache: "no-store",
        });
        if (res.ok) {
          const payload = await res.json();
          setCommissionsData({
            rows: payload.rows || [],
            totals: payload.totals || {
              totalDueMinor: 0,
              totalEarnedMinor: 0,
              totalAccruedMinor: 0,
              totalPaidMinor: 0,
            },
            isPersonalOnly: Boolean(payload.isPersonalOnly),
          });
          setCommissionsError(null);
        }
      } catch {
        /* تجاهل الخطأ المؤقت */
      }
    },
    []
  );

  return (
    <main className="mx-auto max-w-5xl p-4 pb-28">
      {/* الترويسة الرئيسية والروابط الرسمية */}
      <PageHeader
        title="الإدارة والرقابة المالية الطبية"
        subtitle={`${clinicName} — العمليات المالية — ${friendlyDateLong(today)}`}
        links={financeLinks("/finance")}
      />

      {/* شريط التنقل بالركائز الأربع المعيارية للمركز */}
      <FinanceNavigation currentHref="/finance" />

      {readOnlyMoney ? (
        <div role="note" className="mb-4 rounded-2xl border border-sky-200 bg-sky-50 p-3 text-xs font-bold text-sky-900">
          وضع الاطلاع: دورك يقرأ المالية وتقاريرها — القبض والصرف وفتح الوردية للمدير والاستقبال والكاشير.
        </div>
      ) : null}

      {/* رسالة الخطأ العامة إن وُجدت */}
      {error ? (
        <div role="alert" className="mb-5 rounded-2xl border border-red-200 bg-red-50 p-4 text-xs font-bold text-red-800">
          <p>{error}</p>
        </div>
      ) : null}

      {shiftReadError ? (
        <div role="alert" className="mb-4 rounded-2xl border border-red-200 bg-red-50 p-4 text-xs font-bold text-red-800">
          {shiftReadError}
        </div>
      ) : null}
      <div className="mb-4 flex items-center justify-between gap-3">
        {shiftReadState !== "ready" ? <p role="status" className="text-xs text-slate-600">
          {shiftReadState === "loading" ? "جارٍ التحقق من أحدث بيانات الوردية…" : "حالة الوردية غير متاحة. أعد المحاولة قبل إجراء عمليات الصندوق."}
        </p> : <span />}
        <button type="button" onClick={() => void load()} disabled={shiftReadState === "loading" || busy}
          className="rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-bold text-navy-900 disabled:opacity-50">
          {shiftReadState === "error" ? "إعادة المحاولة" : "تحديث بيانات الصندوق"}
        </button>
      </div>

      {/* لوحة المؤشرات الحيوية الخمس وشريط الإجراءات السريعة والتبويبات الأربعة */}
      <FinanceKpis
        canMutate={!readOnlyMoney}
        canCollect={canCollect}
        canExpense={canExpense}
        canShift={canShift}
        canReconcile={canReconcile}
        canViewCommissions={canSeeCommissions}
        canViewReports={canSeeReports}
        activeTab={activeTab}
        onTabChange={setActiveTab}
        baseCurrency={base}
        shiftReadState={shiftReadState}
        isShiftOpen={Boolean(feed?.open)}
        openedBy={feed?.open?.openedBy}
        expectedInBox={expected}
        shiftTotals={feed?.totals ?? null}
        expenseTotals={feed?.expenseTotals ?? null}
        totalDebtsByCurrency={totalDebtsByCurrency}
        debtorsCount={debtorsCount}
        overduePlansCount={plansStats.overdueCount}
        labBalanceState={labBalanceState}
        onOpenQuickCollect={() => setIsQuickCollectOpen(true)}
        onOpenNewExpense={() => {
          setActiveTab("cash");
          setSpending(true);
        }}
        onOpenCloseShift={() => {
          setActiveTab("cash");
          setClosing(true);
        }}
        onOpenLabReconcile={() => {
          setSelectedLabPartyId(null);
          setIsLabReconcileOpen(true);
        }}
        onOpenProfitability={() => setIsProfitabilityOpen(true)}
      />

      {/* محتوى التبويبات الأربعة */}
      {activeTab === "cash" ? (
        <div>
          {shiftReadState !== "ready" ? (
            <div className="rounded-3xl border border-slate-200 bg-white p-12 text-center text-xs text-slate-400">
              {shiftReadState === "loading" ? "جارٍ تحميل بيانات الصندوق…" : "بيانات الصندوق غير متاحة حتى ينجح التحديث."}
            </div>
          ) : null}
          {/* Keep same-shift drafts mounted, but no stale UI can be seen or used.
              A new shift/principal gets a fresh form, never the old counted cash. */}
          {feed && feedPrincipal === principalKey ? <div hidden={shiftReadState !== "ready"} inert={shiftReadState !== "ready"}>
            <CashShiftTab
              key={`${principalKey}:${feed.open?.id ?? "closed"}`}
              canMutate={!readOnlyMoney}
              canCollect={canCollect}
              canExpense={canExpense}
              canShift={canShift}
              shift={feed?.open ?? null}
              payments={feed?.payments ?? []}
              receiptProvenance={feed?.receiptProvenance}
              expenses={feed?.expenses ?? []}
              recentShifts={feed?.recent ?? []}
              expectedInBox={expected}
              baseCurrency={base}
              clinicTimeZone={feed?.clinicTimeZone ?? CLINIC_ZONE_FALLBACK}
              parties={parties}
              isAdmin={admin}
              busy={busy}
              onOpenShift={handleOpenShift}
              onCloseShift={handleCloseShift}
              onCreateExpense={handleCreateExpense}
              onRemoveExpense={handleRemoveExpense}
              onOpenQuickCollect={() => setIsQuickCollectOpen(true)}
              lastVoucherId={lastVoucherId}
              onClearLastVoucher={() => setLastVoucherId(null)}
              lastReceiptId={lastReceiptId}
              onClearLastReceipt={() => setLastReceiptId(null)}
              onReceiptCorrected={(correctedId, replacementId) => {
                setLastReceiptId((current) => (current === correctedId ? replacementId : current));
                void load();
              }}
              spending={spending}
              setSpending={setSpending}
              closing={closing}
              setClosing={setClosing}
            />
          </div> : null}
        </div>
      ) : activeTab !== "accounting" && loading && !feed ? (
        <div className="rounded-3xl border border-slate-200 bg-white p-12 text-center text-xs text-slate-400">
          جارٍ تحميل المنظومة المالية…
        </div>
      ) : activeTab === "receivables" ? (
        /* التبويب ٢: الذمم والتحصيل والمعامل */
        <ReceivablesLabsTab
          canMutate={!readOnlyMoney}
          canCollect={canCollect && shiftReadState === "ready"}
          canReconcile={canReconcile && shiftReadState === "ready"}
          debtRows={debtRows}
          baseCurrency={base}
          clinicName={clinicName}
          clinicPhone={clinicPhone}
          labSummaries={labOverview?.labs ?? []}
          labBalanceState={labBalanceState}
          onReloadLabBalances={() => void reloadLabBalances()}
          labRisks={labOverview?.risks ?? []}
          onOpenCollectForPatient={(p) => {
            void openCollectForPatient(p);
          }}
          onOpenLabReconcileForParty={(partyId) => {
            setSelectedLabPartyId(partyId);
            setIsLabReconcileOpen(true);
          }}
        />
      ) : activeTab === "commissions" ? (
        /* التبويب ٣: عمولات الأطباء والربحية */
        <CommissionsProfitabilityTab
          rows={commissionsData?.rows ?? []}
          baseCurrency={base}
          isPersonalOnly={commissionsData?.isPersonalOnly ?? false}
          isAdmin={admin}
          onOpenProfitability={() => setIsProfitabilityOpen(true)}
          onDateRangeChange={handleCommissionDateChange}
          loading={loading}
          error={commissionsError}
        />
      ) : (
        /* التبويب ٤: الدفاتر والتقارير المحاسبية */
        <AccountingReportsTab
          readState={readPrincipal === principalKey ? accountingReadState : "loading"}
          error={accountingError}
          onRetry={() => void load()}
          balances={accountingData?.balances ?? []}
          cumulativeBalances={accountingData?.cumulativeBalances ?? []}
          throughDate={accountingData?.to ?? ""}
          baseCurrency={base}
          isAdmin={canSeeReports}
          entryCount={accountingData?.entryCount ?? 0}
        />
      )}

      {/* نافذة اختيار المريض لإصدار سند قبض سريع */}
      {canCollect && shiftReadState === "ready" ? <QuickCollectModal
        isOpen={isQuickCollectOpen}
        onClose={() => setIsQuickCollectOpen(false)}
        onSelectPatient={(p) => {
          void openCollectForPatient(p);
        }}
        debtors={debtRows}
        currency={base}
      /> : null}

      {/* نافذة تحصيل الدفعة وإصدار سند القبض والطباعة */}
      {canCollect && shiftReadState === "ready" && selectedCollectPatient ? (
        <CollectPaymentModal
          patientId={selectedCollectPatient.id}
          patientName={selectedCollectPatient.name}
          isOpen={Boolean(selectedCollectPatient)}
          onClose={() => setSelectedCollectPatient(null)}
          onSuccess={(paymentId) => {
            setSelectedCollectPatient(null);
            setLastReceiptId(paymentId);
            void load();
          }}
          suggestedMinor={
            selectedCollectPatient.dueMinor && selectedCollectPatient.dueMinor > 0
              && (selectedCollectPatient.currency === base || selectedCollectPatient.presetInvoice)
              ? selectedCollectPatient.dueMinor
              : undefined
          }
          suggestedCurrency={selectedCollectPatient.currency}
          invoices={selectedCollectPatient.invoices ?? []}
          plans={selectedCollectPatient.plans ?? []}
          presetInvoice={selectedCollectPatient.presetInvoice ?? null}
          contextLabel={
            selectedCollectPatient.dueMinor && selectedCollectPatient.dueMinor > 0
              ? `سداد مديونية مستحقة: ${selectedCollectPatient.name}${
                  selectedCollectPatient.currency !== base && !selectedCollectPatient.presetInvoice
                    ? " — اختر الفاتورة أو الخطة المستهدفة ثم أدخل مبلغ السداد"
                    : ""
                }`
              : undefined
          }
        />
      ) : null}

      {/* معالج تسوية ومطابقة كشوفات المعامل */}
      {canReconcile && shiftReadState === "ready" && isLabReconcileOpen ? (
        <LabReconciliationModal
          initialPartyId={selectedLabPartyId}
          onClose={() => {
            setIsLabReconcileOpen(false);
            setSelectedLabPartyId(null);
          }}
          onSuccess={() => {
            setIsLabReconcileOpen(false);
            setSelectedLabPartyId(null);
            void load();
          }}
        />
      ) : null}

      {/* محاكي فحص وهوامش ربحية الحالات السريرية */}
      {isProfitabilityOpen ? (
        <CaseProfitabilityModal
          currency={base}
          onClose={() => setIsProfitabilityOpen(false)}
        />
      ) : null}
    </main>
  );
}
