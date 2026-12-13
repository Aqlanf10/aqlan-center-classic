import { canonicalInsuranceReceivablesGet } from "@/lib/canonical-insurance";
import { NextResponse } from "next/server";
import { requireSession } from "@/lib/session";
import { hasLiveCapability } from "@/lib/staff-access-server";
import { isCurrency, type Currency } from "@/lib/money";
import { readInsuranceReceivablesStatement } from "@/lib/insurance-db";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const canonical = await canonicalInsuranceReceivablesGet(request);
  if (canonical) return canonical;

  const session = await requireSession();
  if (!session) {
    return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401 });
  }
  if (!(await hasLiveCapability(session, "finance.clinic_totals.view"))) {
    return NextResponse.json({ message: "كشف ذمم شركات التأمين ومطابقة تحصيلاتهم يتطلب صلاحية إجماليات العيادة." }, { status: 403 });
  }
  const url = new URL(request.url);
  const companyId = url.searchParams.get("companyId") ? Number(url.searchParams.get("companyId")) : undefined;
  const currencyRaw = url.searchParams.get("currency");

  try {
    const report = await readInsuranceReceivablesStatement({
      companyId: companyId && Number.isSafeInteger(companyId) && companyId > 0 ? companyId : undefined,
      currency: isCurrency(currencyRaw) ? (currencyRaw as Currency) : undefined,
    });
    return NextResponse.json(report, { headers: { "Cache-Control": "private, no-store" } });
  } catch {
    return NextResponse.json({ message: "تعذّر تحميل كشف ذمم شركات التأمين." }, { status: 500 });
  }
}
