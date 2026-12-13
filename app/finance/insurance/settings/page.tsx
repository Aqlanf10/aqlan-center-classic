import Link from "next/link";
import { FinanceNavigation } from "@/components/FinanceNavigation";
import { InsuranceSettingsWorkspace } from "@/components/finance/InsuranceSettingsWorkspace";
import { requireSession } from "@/lib/session";
import { hasLiveCapability } from "@/lib/staff-access-server";
import { admitCanonicalStaffSession, selectRequestStaffEnvelope } from "@/lib/staff-session-admission";

export const dynamic = "force-dynamic";

function InsuranceSettingsUnavailable() {
  return (
    <section className="mx-auto max-w-7xl px-4 py-6 sm:px-6" dir="rtl">
      <p role="status" className="rounded-xl border border-slate-200 bg-white p-4 text-sm text-slate-700">
        هذه الشاشة تحتاج صلاحية إدارة إعدادات التأمين.
      </p>
    </section>
  );
}

export default async function InsuranceSettingsPage() {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") return <InsuranceSettingsUnavailable />;

  const isCanonical = selected.kind === "canonical";
  let canViewReceivables = false;
  let canViewShifts = false;
  if (selected.kind === "canonical") {
    const view = await admitCanonicalStaffSession(selected.handle).catch(() => null);
    if (!view || (!view.isOwner && !view.capabilities.includes("finance.parties.manage"))) {
      return <InsuranceSettingsUnavailable />;
    }
    canViewReceivables = view.isOwner || view.capabilities.includes("reports.financial.view");
    canViewShifts = view.isOwner || view.capabilities.includes("finance.shifts.view");
  } else {
    const session = await requireSession();
    if (!session || !(await hasLiveCapability(session, "settings.finance.edit").catch(() => false))) {
      return <InsuranceSettingsUnavailable />;
    }
  }

  return (
    <div className="mx-auto max-w-7xl space-y-4 px-4 py-6 sm:px-6" dir="rtl">
      {isCanonical ? (
        <nav aria-label="التنقل المالي الموحّد" className="flex flex-wrap items-center gap-2 rounded-2xl border border-slate-200 bg-white p-3">
          {canViewShifts ? (
            <Link href="/finance" className="rounded-xl bg-slate-100 px-3 py-1.5 text-xs font-bold text-slate-700 hover:bg-slate-200">
              الصندوق والورديات
            </Link>
          ) : null}
          {canViewReceivables ? (
            <Link href="/finance/insurance" className="rounded-xl bg-slate-100 px-3 py-1.5 text-xs font-bold text-slate-700 hover:bg-slate-200">
              ذمم شركات التأمين
            </Link>
          ) : null}
          <span className="rounded-xl bg-navy-900 px-3 py-1.5 text-xs font-bold text-white">
            إعدادات شركات التأمين
          </span>
        </nav>
      ) : (
        <FinanceNavigation currentHref="/finance/insurance/settings" />
      )}
      <InsuranceSettingsWorkspace isAdmin />
    </div>
  );
}
