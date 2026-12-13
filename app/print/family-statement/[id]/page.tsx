import { PrintMetadata, PrintTableFrame } from "@/components/PrintDocument";
import { notFound } from "next/navigation";
import { CLINIC_TIME_ZONE, listPatientPlans, getSettingsSafe } from "@/lib/db";
import { CURRENCIES, CURRENCY_LABEL, formatMoney, type Currency } from "@/lib/money";
import { friendlyDateLong } from "@/lib/reminders";
import { clinicDateString } from "@/lib/schedule";
import { buildFamilyView } from "@/lib/family-view";
import { PrintHeader, PrintFooter } from "@/components/PrintHeader";
import { PrintButton } from "@/components/PrintButton";
import { requireSession } from "@/lib/session";
import { selectRequestStaffEnvelope } from "@/lib/staff-session-admission";
import { statementAgreements, statementAgreementsRequireReview } from "@/lib/statement-lines";

export const dynamic = "force-dynamic";

function balanceCell(minor: number | undefined, currency: Currency): string {
  if (!minor) return "—";
  return minor > 0 ? formatMoney(minor, currency) : `له ${formatMoney(-minor, currency)}`;
}

/**
 * (PAT-4) كشف العائلة — للاطلاع، لا سند.
 *
 * الأفراد ورصيد كلٍّ منهم بكل عملة (المحرّك الكانوني نفسه لكشف حساب المريض) ومجموعٌ لكل عملةٍ على
 * حدة. لمن يرى المال وحده: من يطبع كشف حساب المريض (المدير والاستقبال والكاشير والمحاسب)، والطبيب
 * بصلاحية «مدفوعات مرضاي» لمن يفتح ملفه من الأفراد. الضامن معلومةٌ — السداد يُسجَّل على حساب كل فرد.
 */
export default async function FamilyStatementPage({ params }: { params: Promise<{ id: string }> }) {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") notFound();
  const { id: rawId } = await params;
  const id = Number(rawId);
  if (!Number.isInteger(id) || id <= 0) notFound();

  const today = clinicDateString(new Date(), CLINIC_TIME_ZONE);
  let family: Extract<Awaited<ReturnType<typeof buildFamilyView>>, { ok: true }>["view"];
  let settings: Awaited<ReturnType<typeof getSettingsSafe>>;
  let memberPlans: Array<{ member: (typeof family.members)[number]; plans: Awaited<ReturnType<typeof listPatientPlans>> }>;

  if (selected.kind === "canonical") {
    const { readCanonicalFamilyStatementPrint } = await import("@/lib/canonical-print-reads");
    const canonical = await readCanonicalFamilyStatementPrint(selected.handle, id, today).catch(() => null);
    if (!canonical) notFound();
    family = canonical.family;
    settings = canonical.settings;
    memberPlans = canonical.memberPlans;
  } else {
    const session = await requireSession();
    if (!session) notFound();
    const [result, foundSettings] = await Promise.all([buildFamilyView(session, id), getSettingsSafe()]);
    if (!result.ok || !result.view.canSeeMoney) notFound();
    family = result.view;
    settings = foundSettings;
    memberPlans = await Promise.all(
      family.members.map(async (member) => ({ member, plans: await listPatientPlans(member.id, today) })),
    );
  }

  const currencies = CURRENCIES.filter((currency) =>
    family.members.some((member) => member.balances?.some((line) => line.currency === currency)));
  const totalOf = (currency: Currency) => family.totals?.find((line) => line.currency === currency)?.balanceMinor;
  const agreements = memberPlans
    .map(({ member, plans }) => ({
      member,
      plans: statementAgreements(plans),
      reviewRequired: statementAgreementsRequireReview(plans),
    }))
    .filter((row) => row.plans.length > 0 || row.reviewRequired);
  const g = family.guarantor;
  const guarantor = g.kind === "none" ? "—"
    : g.hidden ? "ضامنٌ من مرضى آخرين"
      : `${g.name ?? ""}${g.patientNumber ? ` (ملف ${g.patientNumber})` : ""}${g.phone ? ` — ${g.phone}` : ""}`;

  return (
    <>
      <PrintButton />
      <div className="sheet sheet-a4">
        <PrintHeader settings={settings} title="كشف حساب العائلة" />

        <PrintMetadata><div className="line"><span>العائلة</span><span style={{ fontWeight: 700 }}>{family.name}</span></div>
        <div className="line"><span>الضامن</span><span>{guarantor}</span></div>
        <div className="line"><span>التاريخ</span><span>{friendlyDateLong(today)}</span></div></PrintMetadata>
        <div className="rule" />

        <PrintTableFrame><table className="items">
          <thead>
            <tr>
              <th>الفرد</th><th>رقم الملف</th><th>الصلة</th>
              {currencies.map((currency) => <th key={currency} className="num">{CURRENCY_LABEL[currency]}</th>)}
            </tr>
          </thead>
          <tbody>
            {family.members.length === 0 ? (
              <tr><td colSpan={3 + currencies.length}>لا أفراد في هذه العائلة</td></tr>
            ) : family.members.map((member) => (
              <tr key={member.id}>
                <td>{member.fullName}</td>
                <td dir="ltr">{member.patientNumber}</td>
                <td>{member.roleLabel}</td>
                {currencies.map((currency) => (
                  <td key={currency} className="num">
                    {balanceCell(member.balances?.find((line) => line.currency === currency)?.balanceMinor, currency)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table></PrintTableFrame>

        <div style={{ marginTop: "5mm" }}>
          {currencies.length === 0 ? (
            <div className="line line-strong"><span>المجموع</span><span>لا أرصدة قائمة</span></div>
          ) : currencies.map((currency) => {
            const total = totalOf(currency) ?? 0;
            return (
              <div className="line line-strong" key={currency}>
                <span>المجموع — {CURRENCY_LABEL[currency]}</span>
                <span className="num">{total === 0 ? "مسدّد" : total > 0 ? formatMoney(total, currency) : `للعائلة ${formatMoney(-total, currency)}`}</span>
              </div>
            );
          })}
        </div>

        {agreements.map(({ member, plans, reviewRequired }) => <div key={member.id} style={{ marginTop: "4mm" }}>
          <p style={{ fontWeight: 700 }}>اتفاقات العلاج — {member.fullName}</p>
          {reviewRequired ? <p role="status">بعض أرصدة اتفاقات هذا الفرد غير متاحة وتحتاج مراجعة مصدرها؛ لا يعني ذلك أنها مسددة. رصيد الحساب أعلاه مستقل عن هذا الملخص.</p> : null}
          {plans.map((plan) => <div key={plan.id} className="line"><span>{plan.title} — المتبقي من الاتفاق</span><span>{formatMoney(plan.progress.remainingMinor, plan.baseCurrency)}</span></div>)}
        </div>)}
        {agreements.length > 0 ? <p className="footer-note">المتبقي من الاتفاقات يشمل أقساطًا مستقبلية؛ المستحق الحالي مستقل عنه.</p> : null}
        <p className="footer-note" style={{ marginTop: "4mm" }}>
          كشفٌ للاطلاع: حساب كل فردٍ مستقل، والسداد يُسجَّل على حساب الفرد نفسه. كل عملةٍ بمجموعها — لا تحويل بين العملات.
        </p>

        <PrintFooter settings={settings} />
      </div>
    </>
  );
}
