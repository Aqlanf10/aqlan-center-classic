import { PrintMetadata } from "@/components/PrintDocument";
import { notFound } from "next/navigation";
import { getExpense, getSettingsSafe, printCount } from "@/lib/db";
import { EXPENSE_CATEGORY_LABEL } from "@/lib/expenses";
import { CURRENCY_LABEL, formatMoney, CLINIC_BASE_CURRENCY } from "@/lib/money";
import { friendlyDateLong, friendlyTime } from "@/lib/reminders";
import { PrintHeader, PrintFooter } from "@/components/PrintHeader";
import { PrintButton, ReprintMark } from "@/components/PrintButton";
import { VoucherAttachments } from "@/components/VoucherAttachments";
import { canReadExpenseVoucher } from "@/lib/expense-voucher-access";
import { requireSession } from "@/lib/session";
import { selectRequestStaffEnvelope } from "@/lib/staff-session-admission";

export const dynamic = "force-dynamic";

/** سند الصرف — ربع ورقة A4، بنفس مقاس سند القبض ليُحفظا معًا في ملف واحد. */
export default async function VoucherPage({ params }: { params: Promise<{ id: string }> }) {
  // الطبيب لا يرى السندات والفواتير: صفحة الطباعة بابٌ خلفي إلى المال لو تُركت
  // مفتوحة لكل من يملك جلسة.
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") notFound();

  const { id: rawId } = await params;
  const id = Number(rawId);
  if (!Number.isInteger(id) || id <= 0) notFound();

  let expense: NonNullable<Awaited<ReturnType<typeof getExpense>>>;
  let settings: Awaited<ReturnType<typeof getSettingsSafe>>;
  let printed: number;

  if (selected.kind === "canonical") {
    const { readCanonicalVoucherPrint } = await import("@/lib/canonical-print-reads");
    const canonical = await readCanonicalVoucherPrint(selected.handle, id).catch(() => null);
    if (!canonical) notFound();
    expense = canonical.expense;
    settings = canonical.settings;
    printed = canonical.printed;
  } else {
    const session = await requireSession();
    if (!session || !canReadExpenseVoucher(session)) notFound();
    const [foundExpense, foundSettings] = await Promise.all([getExpense(id), getSettingsSafe()]);
    printed = await printCount("voucher", id);
    if (!foundExpense) notFound();
    expense = foundExpense;
    settings = foundSettings;
  }

  // (TD-05) الأساس دستوري من الكود.
  const base = CLINIC_BASE_CURRENCY;
  const stamped = new Date(expense.createdAt);
  const dateText = `${stamped.getFullYear()}-${String(stamped.getMonth() + 1).padStart(2, "0")}-${String(stamped.getDate()).padStart(2, "0")}`;

  return (
    <>
      <PrintButton docType="voucher" docId={id} />
      <ReprintMark printed={printed > 0} />
      <div className="sheet sheet-a6">
        <PrintHeader settings={settings} title="سند صرف" compact />

        <PrintMetadata><div className="line">
          <span>رقم السند</span>
          <span className="num" dir="ltr">{expense.voucherNumber}</span>
        </div>
        <div className="line">
          <span>التاريخ</span>
          <span>
            {friendlyDateLong(dateText)} ·{" "}
            {friendlyTime(`${String(stamped.getHours()).padStart(2, "0")}:${String(stamped.getMinutes()).padStart(2, "0")}`)}
          </span>
        </div></PrintMetadata>
        <div className="rule-light" />

        <div className="line">
          <span>صُرف إلى</span>
          <span style={{ fontWeight: 700 }}>{expense.partyName ?? expense.payeeText}</span>
        </div>
        <div className="line">
          <span>البند</span>
          <span>{EXPENSE_CATEGORY_LABEL[expense.category]}</span>
        </div>

        <p className="amount-box">{formatMoney(expense.amountMinor, expense.currency)}</p>

        {expense.currency !== base ? (
          <>
            <div className="line">
              <span>العملة</span>
              <span>{CURRENCY_LABEL[expense.currency]}</span>
            </div>
            <div className="line">
              <span>سعر الصرف يوم الصرف</span>
              <span className="num" dir="ltr">{expense.exchangeRate}</span>
            </div>
            <div className="line line-strong">
              <span>المكافئ</span>
              <span>{formatMoney(expense.baseAmountMinor, base)}</span>
            </div>
          </>
        ) : null}

        {expense.note ? (
          <>
            <div className="rule-light" />
            <p className="footer-note">{expense.note}</p>
          </>
        ) : null}

        <div className="sign-row">
          <span>الصارف: {expense.createdBy ?? "—"}</span>
          <span>المستلم: ................</span>
        </div>

        <PrintFooter settings={settings} />
      </div>
      <VoucherAttachments expenseId={id} />
    </>
  );
}
