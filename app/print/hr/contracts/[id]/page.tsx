import { PrintMetadata } from "@/components/PrintDocument";
import { notFound } from "next/navigation";
import { canManageStaff } from "@/lib/hr";
import { requireSession } from "@/lib/session";
import { selectRequestStaffEnvelope } from "@/lib/staff-session-admission";
import { getSettingsSafe } from "@/lib/db";
import { PrintFooter, PrintHeader } from "@/components/PrintHeader";
import { PrintButton } from "@/components/PrintButton";
import { getContractById, listContractAddenda } from "@/lib/hr-contracts-attendance";
import {
  HR_CONTRACT_TEMPLATE_LABEL,
  HR_CONTRACT_STATUS_LABEL,
  HR_CONTRACT_OPERATIONAL_STATUS_LABEL,
  classifyContractOperationalState,
  filterOfficialContractAddenda,
  hrContractPayMissing,
  type HrContractView,
} from "@/lib/hr-contracts-attendance-shared";
import { formatAmount, CURRENCY_SHORT, type Currency } from "@/lib/money";
import { clinicDateString } from "@/lib/schedule";
import { CLINIC_ZONE_FALLBACK } from "@/lib/clinicZone";

export const dynamic = "force-dynamic";

const PERIOD_LABELS: Record<string, string> = {
  monthly: "شهري",
  weekly: "أسبوعي",
  daily: "يومي",
  per_shift: "لكل وردية",
};

const CONTRACT_PRINT_STYLES = `
  .contract-print-sheet {
    font-size: 10pt;
    line-height: 1.7;
    color: #0f172a;
  }
  .contract-print-sheet .contract-section {
    break-inside: auto;
    margin-bottom: 4.5mm;
  }
  .contract-print-sheet .contract-block,
  .contract-print-sheet .contract-addendum-card,
  .contract-print-sheet .contract-signatures {
    break-inside: avoid;
    page-break-inside: avoid;
  }
  .contract-print-sheet .contract-heading {
    break-after: avoid;
    page-break-after: avoid;
  }
  @media print {
    @page aqlan-hr-contract {
      size: A4 portrait;
      margin: 12mm 12mm 16mm;
      @bottom-center {
        content: counter(page) " / " counter(pages);
        direction: ltr;
        font: 8pt Arial, sans-serif;
        color: #475569;
      }
    }
    .contract-print-sheet {
      page: aqlan-hr-contract;
    }
  }
`;

function LtrCode({ value, className = "" }: { value: string; className?: string }) {
  return (
    <span dir="ltr" className={`font-mono tabular-nums inline-block ${className}`.trim()}>
      {value}
    </span>
  );
}

function isoDatePart(iso: string | null | undefined): string | null {
  if (!iso || typeof iso !== "string") return null;
  const trimmed = iso.trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(trimmed)) return trimmed.slice(0, 10);
  const parsed = new Date(trimmed);
  if (!Number.isFinite(parsed.getTime())) return null;
  return clinicDateString(parsed, CLINIC_ZONE_FALLBACK);
}

export default async function ContractPrintPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") notFound();

  let contract: HrContractView;
  let addenda: HrContractView[] = [];
  let settings = {} as Awaited<ReturnType<typeof getSettingsSafe>>;
  let includePayAmounts = true;

  if (selected.kind === "canonical") {
    const { readCanonicalHrContractPrint } = await import("@/lib/canonical-print-reads");
    const canonical = await readCanonicalHrContractPrint(selected.handle, id).catch(() => null);
    if (!canonical) notFound();
    contract = canonical.contract as HrContractView;
    addenda = canonical.addenda as HrContractView[];
    settings = canonical.settings;
    includePayAmounts = canonical.includePayAmounts;
  } else {
    const session = await requireSession();
    if (!session || !canManageStaff(session.role)) {
      return <p className="p-6 text-sm">طباعة العقود للمدير وحده.</p>;
    }
    const foundContract = await getContractById(id);
    if (!foundContract) {
      notFound();
    }
    contract = foundContract;
    addenda = await listContractAddenda(id);
    settings = await getSettingsSafe();
  }

  const clinicToday = clinicDateString(new Date(), CLINIC_ZONE_FALLBACK);
  const clinicName = settings["clinic.name"] || "مركز عقلان لطب وجراحة الأسنان";
  const currency = contract.salaryCurrency as Currency | null;
  const baseSalary = contract.baseSalaryMinor;
  const commissionRate = contract.commissionRatePercent;
  const periodLabel = PERIOD_LABELS[contract.salaryPeriod ?? ""] ?? "غير مسجلة";

  const isDraftLike = contract.status === "draft" || contract.status === "under_review";
  const operationalState = classifyContractOperationalState(contract, clinicToday);
  const operationalLabel =
    HR_CONTRACT_OPERATIONAL_STATUS_LABEL[operationalState] ||
    HR_CONTRACT_STATUS_LABEL[contract.status] ||
    contract.status;

  // فصل كامل بين المسمّى الوظيفي وعنوان العقد والوصف الوظيفي
  const jobTitle = contract.staffJobTitle?.trim() || null;
  const contractTitle = contract.title?.trim() || null;
  const jobDescription = contract.termsPayload?.jobDescription?.trim() || null;

  // فصل تاريخ التوقيع الفعلي عن تاريخ بدء السريان وتاريخ الاعتماد الإداري
  const isSigned = Boolean(contract.signedByCenter || contract.signedByStaff || contract.signedAt);
  const signedDate = isSigned ? isoDatePart(contract.signedAt) : null;
  const approvedDate = isoDatePart(contract.approvedAt);

  // ساعات العمل المعتمدة مع الوحدة
  const workingHoursPerWeek =
    typeof contract.termsPayload?.workingHoursPerWeek === "number" &&
    Number.isFinite(contract.termsPayload.workingHoursPerWeek) &&
    contract.termsPayload.workingHoursPerWeek > 0
      ? contract.termsPayload.workingHoursPerWeek
      : null;
  const workingHoursSummary = contract.termsPayload?.workingHoursSummary?.trim() || null;

  // سياسة العمولة الموثّقة عند إبرام/إنشاء العقد (إن وُجدت)
  const commissionSnapshot = contract.termsPayload?.commissionPolicySnapshot ?? null;

  // البنود والشروط
  const clausesList =
    Array.isArray(contract.termsPayload?.clauses) && contract.termsPayload.clauses.length > 0
      ? contract.termsPayload.clauses.map((c) => c.trim()).filter(Boolean)
      : [];
  const notesText = contract.notes?.trim() || null;

  // استبعاد الملاحق المسودات أو قيد المراجعة أو الملغاة من العقد الرسمي نهائيًا
  const officialAddenda = filterOfficialContractAddenda(addenda, clinicToday);

  return (
    <div className="sheet sheet-a4 print-document contract-print-sheet" dir="rtl">
      <style>{CONTRACT_PRINT_STYLES}</style>
      <div className="mb-4 flex justify-end print:hidden">
        <PrintButton />
      </div>

      <PrintHeader
        title={isDraftLike ? "مسودة عقد عمل غير معتمدة" : "عقد عمل وظيفي"}
        settings={settings}
      />

      {isDraftLike && (
        <div
          data-testid="contract-draft-banner"
          className="mb-4 rounded-lg border-2 border-amber-400 bg-amber-50 px-4 py-2 text-center text-xs font-bold text-amber-900"
        >
          مسودة للمراجعة فقط — هذه النسخة غير معتمدة إداريًا ولا تُعدّ عقدًا ساريًا قبل الاعتماد والتوقيع.
        </div>
      )}

      {operationalState === "approved_future" && (
        <div
          data-testid="contract-future-banner"
          className="mb-4 rounded-lg border border-sky-300 bg-sky-50 px-4 py-2 text-center text-xs font-bold text-sky-900"
        >
          عقد معتمد إداريًا — غير سارٍ بعد، يبدأ سريانه بتاريخ{" "}
          <LtrCode value={contract.startDate} className="font-bold" />.
        </div>
      )}

      <div className="my-5 space-y-5 text-sm leading-relaxed text-gray-900">
        {/* بطاقة البيانات المرجعية للعقد */}
        <PrintMetadata>
          <div>
            <span className="font-semibold text-gray-600">رقم العقد: </span>
            <LtrCode value={contract.contractNumber} className="font-bold" />
          </div>
          <div>
            <span className="font-semibold text-gray-600">حالة العقد: </span>
            <span className="font-bold">{operationalLabel}</span>
          </div>
          <div>
            <span className="font-semibold text-gray-600">تاريخ بدء السريان: </span>
            <LtrCode value={contract.startDate} className="font-bold" />
          </div>
          <div>
            <span className="font-semibold text-gray-600">تاريخ التوقيع: </span>
            {signedDate ? (
              <LtrCode value={signedDate} className="font-bold" />
            ) : (
              <span className="text-gray-600">غير مسجّل</span>
            )}
          </div>
          {approvedDate && (
            <div>
              <span className="font-semibold text-gray-600">تاريخ الاعتماد الإداري: </span>
              <LtrCode value={approvedDate} className="font-bold" />
            </div>
          )}
          {contractTitle && (
            <div>
              <span className="font-semibold text-gray-600">عنوان العقد: </span>
              <span className="font-bold">{contractTitle}</span>
            </div>
          )}
        </PrintMetadata>

        {/* تمهيد وأطراف العقد */}
        <div className="contract-block rounded-lg bg-gray-50 p-4 border border-gray-200 space-y-2">
          <p className="font-bold">
            حُرّر هذا العقد ليبدأ سريانه اعتبارًا من تاريخ{" "}
            <LtrCode value={contract.startDate} className="font-bold" />
            {signedDate ? (
              <>
                {" "}
                (تاريخ التوقيع الموثّق: <LtrCode value={signedDate} className="font-bold" />)
              </>
            ) : (
              " (تاريخ التوقيع: غير مسجّل بعد)"
            )}{" "}
            بين كلٍّ من:
          </p>
          <p>
            <span className="font-bold">الطرف الأول (صاحب العمل): </span>
            {clinicName}، ويمثله في التوقيع الإدارة العامة.
          </p>
          <p>
            <span className="font-bold">الطرف الثاني (الموظف/الطبيب): </span>
            الأخ/الأخت: <span className="font-bold text-base">{contract.staffName}</span>
            {" — "}
            <span className="font-semibold text-gray-700">المسمّى الوظيفي: </span>
            <span data-testid="contract-job-title" className="font-bold">
              {jobTitle ?? "غير مسجّل"}
            </span>
            .
          </p>
          {contractTitle && (
            <p className="text-xs text-gray-700">
              <span className="font-semibold">موضوع / عنوان العقد: </span>
              {contractTitle}
            </p>
          )}
        </div>

        {/* البنود الجوهرية */}
        <div className="space-y-4">
          <section className="contract-section contract-block">
            <h3 className="contract-heading font-bold text-base border-b pb-1 mb-2">
              أولاً: نطاق ونوع التعاقد والوصف الوظيفي
            </h3>
            <p>
              اتفق الطرفان على أن يعمل الطرف الثاني لدى الطرف الأول بموجب (
              <span className="font-bold">
                {HR_CONTRACT_TEMPLATE_LABEL[contract.templateKind] || contract.templateKind}
              </span>
              ) بصفة{" "}
              <span className="font-bold">{jobTitle ?? "غير مسجّل في ملف الموظف"}</span>، وتحت
              إشراف وإدارة الطرف الأول.
            </p>
            {jobDescription && (
              <div
                data-testid="contract-job-description"
                className="mt-2 rounded-md border border-gray-200 bg-gray-50/70 p-2.5 text-xs"
              >
                <span className="font-bold text-gray-700 block mb-0.5">
                  الوصف والواجبات الوظيفية:
                </span>
                <div className="whitespace-pre-wrap leading-relaxed text-gray-800">
                  {jobDescription}
                </div>
              </div>
            )}
          </section>

          <section className="contract-section contract-block">
            <h3 className="contract-heading font-bold text-base border-b pb-1 mb-2">
              ثانياً: مدة العقد وفترة التجربة والدوام
            </h3>
            <p>
              يبدأ سريان هذا العقد من تاريخ{" "}
              <LtrCode value={contract.startDate} className="font-bold" />
              {contract.endDate ? (
                <span>
                  {" "}
                  وينتهي بتاريخ <LtrCode value={contract.endDate} className="font-bold" /> ما لم يتم
                  تجديده باتفاق الطرفين.
                </span>
              ) : (
                <span> ويُعدّ ساريًا لمدة غير محددة حتى إنهائه وفق الأصول المعتمدة.</span>
              )}
              {contract.probationEndDate && (
                <span>
                  {" "}
                  وتُعدّ الفترة حتى تاريخ{" "}
                  <LtrCode value={contract.probationEndDate} className="font-bold" /> فترة تجربة
                  واختبار.
                </span>
              )}
            </p>
            {(workingHoursPerWeek !== null || workingHoursSummary) && (
              <div className="mt-2 space-y-1 text-sm">
                {workingHoursPerWeek !== null && (
                  <p data-testid="contract-working-hours-week">
                    - ساعات العمل الأسبوعية المعتمدة:{" "}
                    <span className="font-bold font-mono tabular-nums">
                      {workingHoursPerWeek}
                    </span>{" "}
                    ساعة أسبوعيًا.
                  </p>
                )}
                {workingHoursSummary && (
                  <p data-testid="contract-working-hours-summary">
                    - تفاصيل الدوام والورديات: {workingHoursSummary}
                  </p>
                )}
              </div>
            )}
          </section>

          <section className="contract-section contract-block">
            <h3 className="contract-heading font-bold text-base border-b pb-1 mb-2">
              ثالثاً: المقابل المالي والأجر وسياسة العمولة
            </h3>
            {!includePayAmounts ? (
              <p
                data-testid="contract-pay-masked"
                className="rounded-md border border-slate-200 bg-slate-50 p-2.5 text-xs text-slate-600"
              >
                تفاصيل المبالغ والأجور محجوبة لعدم توفّر صلاحية إدارة الرواتب في حساب الطابع.
              </p>
            ) : (
              <div className="space-y-1.5">
                {(() => {
                  const missingPay = hrContractPayMissing(contract).filter(
                    (label) => !(commissionSnapshot?.summaryAr && label.includes("نسبة")),
                  );
                  return missingPay.length > 0 ? (
                    <p className="text-amber-800 text-xs font-semibold">
                      شروط الأجر غير مكتملة: {missingPay.join("، ")}.
                    </p>
                  ) : null;
                })()}
                {baseSalary !== null && currency !== null && (
                  <p>
                    - الراتب الأساسي ({periodLabel}):{" "}
                    <span className="font-bold font-mono tabular-nums">
                      {formatAmount(baseSalary, currency)} {CURRENCY_SHORT[currency] || currency}
                    </span>
                    .
                  </p>
                )}
                {commissionSnapshot ? (
                  <div
                    data-testid="contract-commission-snapshot"
                    className="rounded-md border border-emerald-200 bg-emerald-50/50 p-2.5 text-xs space-y-1"
                  >
                    <p className="font-bold text-emerald-950">
                      - سياسة العمولة الموثّقة وقت العقد: {commissionSnapshot.summaryAr}
                    </p>
                    <p className="text-emerald-900">
                      النسبة المعتمدة:{" "}
                      <span className="font-bold font-mono tabular-nums">
                        {commissionSnapshot.ratePercent}%
                      </span>{" "}
                      ({commissionSnapshot.modeLabelAr}) — أساس الاحتساب:{" "}
                      <span className="font-semibold">{commissionSnapshot.basisLabelAr}</span>
                      {" — "}خصم تكلفة المعمل:{" "}
                      <span className="font-semibold">
                        {commissionSnapshot.deductLabCost ? "نعم" : "لا"}
                      </span>
                      {" — "}خصم تكلفة المواد:{" "}
                      <span className="font-semibold">
                        {commissionSnapshot.deductMaterialCost ? "نعم" : "لا"}
                      </span>
                      {commissionSnapshot.effectiveFrom ? (
                        <>
                          {" "}
                          — سارية من:{" "}
                          <LtrCode value={commissionSnapshot.effectiveFrom.slice(0, 10)} className="font-semibold" />
                        </>
                      ) : null}
                      .
                    </p>
                  </div>
                ) : commissionRate !== null ? (
                  <p>
                    - نسبة العمولة المتفق عليها:{" "}
                    <span className="font-bold text-emerald-800 font-mono tabular-nums">
                      {commissionRate}%
                    </span>{" "}
                    وفق سياسة احتساب العمولات السارية في النظام المالي للمركز وتاريخ سريانها الموثّق.
                  </p>
                ) : null}
              </div>
            )}
          </section>

          {(clausesList.length > 0 || notesText) && (
            <section className="contract-section">
              <h3 className="contract-heading font-bold text-base border-b pb-1 mb-2">
                رابعاً: البنود والشروط العامة
              </h3>
              {clausesList.length > 0 ? (
                <div className="space-y-2 leading-relaxed">
                  {clausesList.map((clause, index) => (
                    <p key={index} className="contract-block whitespace-pre-wrap">
                      {clause}
                    </p>
                  ))}
                </div>
              ) : null}
              {notesText ? (
                <div className="contract-block mt-2 whitespace-pre-wrap leading-relaxed text-gray-800">
                  {notesText}
                </div>
              ) : null}
            </section>
          )}

          {/* الملاحق المعتمدة فقط — تُستبعد المسودات وقيد المراجعة والملغاة نهائيًا */}
          {officialAddenda.length > 0 && (
            <section className="contract-section" data-testid="contract-official-addenda">
              <h3 className="contract-heading font-bold text-base border-b pb-1 mb-2">
                الملاحق الرسمية المعتمدة لهذا العقد
              </h3>
              <div className="space-y-3">
                {officialAddenda.map(({ addendum: ad, phase }) => (
                  <div
                    key={ad.id}
                    data-testid={`official-addendum-${ad.id}`}
                    data-addendum-phase={phase}
                    className="contract-addendum-card rounded-lg border border-gray-200 p-3 bg-gray-50"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="font-bold">
                        {ad.title} (<LtrCode value={ad.contractNumber} />)
                      </div>
                      <span
                        className={`rounded-full px-2 py-0.5 text-[11px] font-bold ${
                          phase === "future_approved"
                            ? "bg-sky-100 text-sky-900"
                            : phase === "ended"
                              ? "bg-slate-200 text-slate-700"
                              : "bg-emerald-100 text-emerald-900"
                        }`}
                      >
                        {phase === "future_approved"
                          ? "ملحق معتمد إداريًا — غير نافذ بعد"
                          : phase === "ended"
                            ? "ملحق منتهٍ"
                            : "ملحق ساري حاليًا"}
                      </span>
                    </div>
                    <div className="mt-1 text-xs text-gray-700">
                      {phase === "future_approved" ? (
                        <>
                          يبدأ سريان هذا الملحق اعتبارًا من تاريخ{" "}
                          <LtrCode value={ad.startDate} className="font-bold" /> (ولا يؤثر على
                          الفترات السابقة لهذا التاريخ).
                        </>
                      ) : phase === "ended" ? (
                        <>
                          سرى من <LtrCode value={ad.startDate} className="font-bold" />
                          {ad.endDate ? (
                            <>
                              {" "}
                              حتى <LtrCode value={ad.endDate} className="font-bold" />
                            </>
                          ) : null}
                          .
                        </>
                      ) : (
                        <>
                          ساري منذ <LtrCode value={ad.startDate} className="font-bold" />.
                        </>
                      )}
                    </div>
                    <div className="mt-1.5 whitespace-pre-wrap text-xs text-gray-800">
                      {ad.addendumReason || ad.notes || "—"}
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}
        </div>

        {/* التوقيعات */}
        <div className="contract-signatures print-document-signatures mt-10 pt-6 border-t grid grid-cols-2 gap-6 text-center">
          <div>
            <div className="font-bold mb-10">توقيع وختم الطرف الأول (المركز)</div>
            <div className="text-xs text-gray-500">
              {contract.signedByCenter
                ? "تم توثيق التوقيع في السجل"
                : "............................................"}
            </div>
          </div>
          <div>
            <div className="font-bold mb-10">توقيع الطرف الثاني (الموظف)</div>
            <div className="text-xs text-gray-500">
              {contract.signedByStaff
                ? "تم توثيق التوقيع في السجل"
                : "............................................"}
            </div>
          </div>
        </div>
      </div>

      <PrintFooter settings={settings} />
    </div>
  );
}
