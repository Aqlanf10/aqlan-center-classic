import { NextResponse } from "next/server";
import * as dbModule from "@/lib/db";
import {
  getSettings, listPatientPlans, patientLedger, patientReceiptRemainders, patientReversedInstallmentRecoveries,
} from "@/lib/db";
import { openingBalanceAccess } from "@/lib/opening-access";
import { planLedgerSummary } from "@/lib/plans";
import {
  CLINIC_BASE_CURRENCY, patientBalancesByCurrency, toCurrencyPaymentLikes,
} from "@/lib/money";
import { CLINIC_TIME_ZONE, openingMinorsOf } from "@/lib/db";
import { clinicDateString } from "@/lib/schedule";
import { requireSession } from "@/lib/session";
import { canAccessPatient } from "@/lib/patient-access";
import { resolveLiveStaffAccess } from "@/lib/staff-access-server";
import { listLegacyBalanceArrangements, listLegacyOpeningPositions } from "@/lib/legacy-balance-arrangements-db";
import { readReceiptProvenance } from "@/lib/receipt-provenance-db";
import { readReceptionPatientAccount } from "@/lib/reception-patient-account";
import { readPatientInsuranceSummary } from "@/lib/insurance-db";
import { selectRequestStaffEnvelope } from "@/lib/staff-session-admission";
import { NO_STORE, canonicalPatientReadFailure } from "@/lib/canonical-patient-http";
import { readCanonicalPatientLedger } from "@/lib/canonical-patient-account";


export const dynamic = "force-dynamic";

/** حساب المريض: فواتيره ودفعاته ورصيده — الرقم الذي يُسأل عنه على الباب. */
export async function GET(_request: Request, context: { params: Promise<{ id: string }> }) {
  // M2 slice 88: finance.patient-ledger.view inside the patient scope; the same body, grants for the controls.
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  if (selected.kind === "canonical") {
    try { return NextResponse.json(await readCanonicalPatientLedger(selected.handle, Number((await context.params).id)), { headers: NO_STORE }); }
    catch (error) { return canonicalPatientReadFailure(error, "تعذّر تحميل حساب المريض."); }
  }

  const session = await requireSession();
  if (!session) {
    return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401 });
  }
  const { id: rawId } = await context.params;
  const id = Number(rawId);
  if (!Number.isInteger(id) || id <= 0) {
    return NextResponse.json({ message: "رقم المريض غير صالح." }, { status: 400 });
  }

  const liveAccess = await resolveLiveStaffAccess(session);
  if (!liveAccess || liveAccess.patientScope === "none" || !liveAccess.effective["finance.patient_balance.view"]) {
    return NextResponse.json(
      { message: "غير مصرّح لك بالاطلاع على حساب هذا المريض." },
      { status: 403 },
    );
  }
  if (liveAccess.patientScope === "own") {
    const allowed = await canAccessPatient(session, id);
    if (!allowed) {
      return NextResponse.json(
        { message: "غير مصرّح لك بالاطلاع على حساب هذا المريض." },
        { status: 403 },
      );
    }
  }

  try {
    const today = clinicDateString(new Date(), CLINIC_TIME_ZONE);
    let hasLivePool = false;
    try {
      hasLivePool = "getPool" in dbModule && typeof (dbModule as { getPool?: unknown }).getPool === "function";
    } catch {
      hasLivePool = false;
    }
    if (session.role === "reception" && hasLivePool) {
      const [account, settings, installmentRecovery, arrangements, insurance] = await Promise.all([
        readReceptionPatientAccount(id, true),
        getSettings().catch(() => null),
        patientReversedInstallmentRecoveries(id),
        listLegacyBalanceArrangements(id, today),
        readPatientInsuranceSummary(id),
      ]);
      const openingAccess = openingBalanceAccess(
        session.role,
        settings?.["finance.reception_adds_opening_balance"] === "true",
      );
      const legacy = {
        legacyBalanceArrangements: arrangements.map(
          ({ id: arrId, currency, cadence, installmentMinor, startingDueMinor, firstDueDate, progress }) => ({
            id: arrId,
            currency,
            cadence,
            installmentMinor,
            startingDueMinor,
            firstDueDate,
            progress,
            note: null,
          }),
        ),
        legacyOpeningPositions: account.legacyOpeningPositions,
        legacyArrangementAccess: { manage: true },
      };
      const ledger = account.invoiceWorkspace!;
      const receiptProvenance = await readReceiptProvenance(ledger.payments.map((p) => p.id));
      return NextResponse.json(
        {
          ...ledger,
          receiptProvenance,
          ...legacy,
          insurance,
          openingAccess,
          clinicTimeZone: CLINIC_TIME_ZONE,
          installmentRecovery,
          opening: ledger.openings.find((r) => r.currency === CLINIC_BASE_CURRENCY) ?? null,
        },
        { headers: { "Cache-Control": "private, no-store" } },
      );
    }
    const [
      { invoices, payments, openings }, plans, settings, receiptRemaining,
      legacyBalanceArrangements, legacyOpeningPositions, installmentRecovery, insurance,
    ] = await Promise.all([
      patientLedger(id),
      listPatientPlans(id, today),
      getSettings().catch(() => null),
      // (RC-1) المتبقي غير المعكوس من كل سند — للمدير وحده (زرّ «تصحيح السند» له وحده).
      session.role === "admin" ? patientReceiptRemainders(id) : Promise.resolve(undefined),
      listLegacyBalanceArrangements(id, today),
      listLegacyOpeningPositions(id),
      patientReversedInstallmentRecoveries(id),
      readPatientInsuranceSummary(id),
    ]);
    /* (TD-05) أرصدة بعملاتها المستقلة: كل عملة اتفاقٍ بدلوها، والدفعات تسوّي
       دلو فاتورتها إن رُبطت به، ودلو خطتها إن قُيّدت عليها (المقدَّمة قبل
       الفوترة)، وإلا دلو الأساس — لا رقمٌ واحد يمزج العملات. */
    const balances = patientBalancesByCurrency(
      invoices.map((invoice) => ({
        totalMinor: invoice.totalMinor,
        discountMinor: invoice.discountMinor,
        status: invoice.status,
        baseCurrency: invoice.baseCurrency,
        ...(invoice.insuranceApprovedMinor ? { insuranceApprovedMinor: invoice.insuranceApprovedMinor } : {}),
      })),
      toCurrencyPaymentLikes(
        id,
        payments.map((payment) => ({
          settlementAllocation: payment.settlementAllocation,
        amountMinor: payment.amountMinor,
          currency: payment.currency,
          exchangeRate: payment.exchangeRate,
          baseAmountMinor: payment.baseAmountMinor,
          kind: payment.kind,
          invoiceId: payment.invoiceId,
          planId: payment.planId,
          openingCurrency: payment.openingCurrency,
        })),
        // (المراجعة النهائية للمال ٢) المرجع يحمل مالكه — ومستندات هذا الحساب من
        // المريض نفسه فالملكية تُطابَق حكمًا وتُمنح صريحةً للمسار القانوني.
        new Map(invoices.map((invoice) => [invoice.id, { patientId: id, currency: invoice.baseCurrency }])),
        new Map(plans.map((plan) => [plan.id, { patientId: id, currency: plan.baseCurrency }])),
      ),
      openingMinorsOf(openings),
    );
    // النظرة المفردة القديمة (دلو الأساس) بقيت للتوافق مع من يقرأ حقلًا واحدًا.
    const balance = balances[CLINIC_BASE_CURRENCY];
    // Display metadata only, after patient authorization and the canonical read.
    const receiptProvenance = await readReceiptProvenance(payments.map((payment) => payment.id));
    return NextResponse.json({
      clinicTimeZone: CLINIC_TIME_ZONE,
      // (P1-5ب) opening: الرصيد اليمني للتوافق مع القرّاء القدامى؛ openings: كل العملات.
      invoices, payments, opening: openings.find((row) => row.currency === CLINIC_BASE_CURRENCY) ?? null, openings, balance, balances, baseCurrency: CLINIC_BASE_CURRENCY,
      // قصص الخطط: الخطة اتفاق لا دَين، لكن الحساب الذي يصمت عن اتفاقٍ قائم
      // يبدو ملفًّا مفكّكًا — وهذا هو الجسر.
      plans: plans.map(planLedgerSummary),
      // (DAY1) من يضيف/يعدّل الرصيد السابق — الشاشة تُظهر ما يُسمح به فقط، والخادم يفرضه.
      ...(receiptRemaining ? { receiptRemaining } : {}),
      receiptProvenance,
      openingAccess: openingBalanceAccess(session.role, settings?.["finance.reception_adds_opening_balance"] === "true"),
      legacyBalanceArrangements,
      legacyOpeningPositions,
      installmentRecovery,
      insurance,
      legacyArrangementAccess: { manage: session.role === "admin" || session.role === "reception" },
    });
  } catch {
    return NextResponse.json({ message: "تعذّر تحميل حساب المريض." }, { status: 500 });
  }
}
