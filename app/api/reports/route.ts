import { NextResponse } from "next/server";
import { isDisbursementReport, isKnownUnifiedReport, projectReportForRole } from "@/lib/report-access";
import { requireSession } from "@/lib/session";
import { CLINIC_TIME_ZONE } from "@/lib/db";
import { ReportInputError, buildReport, dbTodayISO, parseFilters, reportOptions, validateCustomReportRange } from "@/lib/reports";
import { canAccessLiveUnifiedReport } from "@/lib/staff-access-server";
import { selectRequestStaffEnvelope } from "@/lib/staff-session-admission";
import { NO_STORE } from "@/lib/canonical-patient-http";
import { canonicalUnifiedReportsGet } from "@/lib/canonical-reports-audit-executive";

export const dynamic = "force-dynamic";

/**
 * مسار التقارير الموحد — نوع التقرير معاملٌ واحد، والباقي فلاتر مشتركة.
 *
 * الصلاحية: التقارير كلها مالية أو تمس أرصدة المرضى، فبابها واحد — صلاحية المال
 * (المدير والاستقبال). الطبيب الذي لا صلاحية مالية له لا يرى هذه التقارير أصلًا،
 * وهو عين ما تنص عليه وثيقة المتطلبات (البند ١١): تقرير الطبيب المالي للإدارة.
 */
export async function GET(request: Request) {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind === "canonical") {
    return canonicalUnifiedReportsGet(request, selected.handle);
  }
  const session = await requireSession();
  if (!session) {
    return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401 });
  }
  const params = new URL(request.url).searchParams;
  const report = params.get("report") ?? "daily";

  const internal = isDisbursementReport(report);
  const responseHeaders = internal || session.role === "reception"
    ? { "Cache-Control": "private, no-store, max-age=0", "Vary": "Cookie, Authorization" }
    : undefined;

  /*
   * الاستقبال يدير الصندوق لكنه لا يرى دخل المركز/الربحية/العمولات.
   * الفصل هنا خادميّ: إخفاء زرٍّ وحده لا يمنع طلب API مباشرًا.
   */
  // نوعٌ مجهول خطأ مدخلات (400) قبل سؤال الصلاحية — لا نكشف قائمة التقارير لغير المخوّل بأكثر من هذا.
  if (!isKnownUnifiedReport(report)) {
    return NextResponse.json({ message: "نوع تقرير غير معروف." }, { status: 400 });
  }
  const reportAccess = await canAccessLiveUnifiedReport(session, report);
  if (!reportAccess.allowed) {
    return NextResponse.json(
      { message: internal || session.role === "reception"
          ? "هذا التقرير مالي/إداري ويتطلب صلاحية التقارير المالية."
          : session.role === "accountant"
          ? "هذا التقرير تشغيلي/سريري وخارج صلاحياتك الحالية."
          : "مركز التقارير غير متاح ضمن صلاحياتك الحالية." },
      { status: 403, headers: responseHeaders },
    );
  }

  if (report === "options") {
    try {
      return NextResponse.json(await reportOptions(), { headers: responseHeaders });
    } catch {
      return NextResponse.json({ message: "تعذّر تحميل خيارات الفلاتر." }, { status: 500, headers: responseHeaders });
    }
  }

  try {
    // التحقق من المدخلات الخام قبل أن يستبدل محلّل الفلاتر تاريخًا غير صالح بقيمة افتراضية.
    validateCustomReportRange(params);
    // «اليوم» من القاعدة نفسها — مطابقةً للطريقة التي حُسبت بها تواريخ كل حركة.
    const filters = parseFilters(params, await dbTodayISO());
    const builtReport = await buildReport(report, filters);
    const hasFinancialReportCap = Boolean(reportAccess.snapshot?.effective["reports.financial.view"]);
    const result = hasFinancialReportCap ? builtReport : projectReportForRole(builtReport, "reception");
    /* (P1-2) العقد الذي تقرؤه الصفحة (`LoadedReport`): التقرير داخل `result`. كان
       يُعاد مسطّحًا ({...result}) فتقرأ الصفحة `data.result` غير معرَّف وتنهار لكل
       مستخدم — والمسار نفسه يعيد 200. */
    return NextResponse.json({
      result, generatedAt: new Date().toISOString(), generatedBy: session.username,
      clinicTimeZone: CLINIC_TIME_ZONE,
    }, { headers: responseHeaders });
  } catch (error) {
    // رسائل المدخلات عربية مكتوبة للمستخدم؛ غيرها لا تُكشف تفاصيله (CLAUDE.md).
    if (error instanceof ReportInputError) {
      return NextResponse.json({ message: error.message }, { status: 400, headers: responseHeaders });
    }
    return NextResponse.json({ message: "تعذّر إعداد التقرير. أعد المحاولة." }, { status: 500, headers: responseHeaders });
  }
}
