"use client";

import Link from "next/link";
import { FinanceNavigation } from "@/components/FinanceNavigation";
import { InsuranceReceivablesWorkspace } from "@/components/finance/InsuranceReceivablesWorkspace";
import { useSession } from "@/components/SessionProvider";
import { CLINIC_ZONE_FALLBACK } from "@/lib/clinicZone";

export default function InsuranceFinancePage() {
  const session = useSession();
  const todayIso = new Intl.DateTimeFormat("en-CA", { timeZone: CLINIC_ZONE_FALLBACK }).format(new Date());

  const isCanonical = session?.canonical === true;
  const canManageInsurance = isCanonical
    ? session?.isOwner === true || Boolean(session?.capabilities?.includes("finance.parties.manage"))
    : session?.role === "admin";
  const canViewShifts = isCanonical && (session?.isOwner === true || Boolean(session?.capabilities?.includes("finance.shifts.view")));

  return (
    <div className="mx-auto max-w-7xl space-y-4 px-4 py-6 sm:px-6" dir="rtl">
      {isCanonical ? (
        <nav aria-label="التنقل المالي الموحّد" className="flex flex-wrap items-center gap-2 rounded-2xl border border-slate-200 bg-white p-3">
          {canViewShifts ? (
            <Link href="/finance" className="rounded-xl bg-slate-100 px-3 py-1.5 text-xs font-bold text-slate-700 hover:bg-slate-200">
              الصندوق والورديات
            </Link>
          ) : null}
          <span className="rounded-xl bg-navy-900 px-3 py-1.5 text-xs font-bold text-white">
            ذمم شركات التأمين
          </span>
          {canManageInsurance ? (
            <Link href="/finance/insurance/settings" className="rounded-xl bg-slate-100 px-3 py-1.5 text-xs font-bold text-slate-700 hover:bg-slate-200">
              إعدادات شركات التأمين
            </Link>
          ) : null}
        </nav>
      ) : (
        <FinanceNavigation currentHref="/finance/insurance" />
      )}
      <InsuranceReceivablesWorkspace isAdmin={canManageInsurance} todayIso={todayIso} />
    </div>
  );
}
