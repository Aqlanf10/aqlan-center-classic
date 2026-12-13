import { canAccessPatient } from "@/lib/patient-access";
import { notFound } from "next/navigation";
import { CLINIC_TIME_ZONE, getPayment, getSettingsSafe, printCount } from "@/lib/db";
import { CURRENCY_LABEL, formatMoney, CLINIC_BASE_CURRENCY } from "@/lib/money";
import { formatClinicTimestamp } from "@/lib/clinic-clock";
import { PrintHeader, PrintFooter } from "@/components/PrintHeader";
import { PrintButton, ReprintMark } from "@/components/PrintButton";
import { selectRequestStaffEnvelope } from "@/lib/staff-session-admission";
import { mayPrintReceipt } from "@/lib/receipt-print-authority";
import { readCanonicalReceiptPrint } from "@/lib/canonical-payment-reads";
import { requireSession } from "@/lib/session";
import { resolveLiveStaffAccess } from "@/lib/staff-access-server";
import { readReceiptProvenance } from "@/lib/receipt-provenance-db";
import { receiptDocumentTitle } from "@/lib/receipt-provenance";
import { ReceiptProvenance } from "@/components/ReceiptProvenance";

export const dynamic = "force-dynamic";

/**
 * سند القبض — ربع ورقة A4.
 *
 * قرار المالك: «اريد السند يكون ربع ورقه اي فور… بحيث ما نخسر ورق كثير». وهو قرار
 * صحيح عمليًا: العيادة تطبع عشرات السندات يوميًا، وورقة كاملة لسطرين هدرٌ يُشترى
 * بالعملة الصعبة.
 *
 * والسند يحمل **العملة المدفوعة وسعر الصرف ومكافئها**: مريضٌ دفع مئة دولار يجب أن
 * يرى في ورقته أنه دفع مئة دولار، لا رقمًا بالريال لا يعرف من أين جاء.
 */
export default async function ReceiptPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams?: Promise<{ patientId?: string | string[] }> }) {
  const { id: rawId } = await params;
  const id = Number(rawId);
  if (!Number.isSafeInteger(id) || id <= 0) notFound();
  const expected = (await searchParams)?.patientId;
  if (expected !== undefined && (typeof expected !== "string" || !/^[1-9]\d*$/.test(expected))) notFound();
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") notFound();
  const receipt = selected.kind === "canonical"
    ? await readCanonicalReceiptPrint(selected.handle, id).catch(() => null)
    : await readLegacyReceipt(id, expected);
  if (!receipt || (expected !== undefined && expected !== String(receipt.payment.patientId))) notFound();
  const { payment, provenance, printed, settings } = receipt;

  // (TD-05) الأساس دستوري من الكود.
  const base = CLINIC_BASE_CURRENCY;
  // Receipt creation is its source instant, not a clinical signature or print time.
  const createdText = formatClinicTimestamp(payment.createdAt, CLINIC_TIME_ZONE);
  const isRefund = payment.kind === "refund";

  return (
    <>
      <PrintButton docType="receipt" docId={id} />
      <ReprintMark printed={printed > 0} />
      <p className="receipt-print-instruction">استخدم زر «اطبع» في صفحة السند لتسجيل الطباعة.</p>
      <div className="sheet sheet-a6 receipt-print-sheet">
        <PrintHeader settings={settings} title={receiptDocumentTitle(payment.kind, provenance)} compact />

        {/* Native A6 keeps its compact identity flow; the shared boxed grid
            adds enough vertical padding to split receipts with provenance. */}
        <div className="line">
          <span>رقم السند</span>
          <span className="num" dir="ltr">{payment.receiptNumber}</span>
        </div>
        <div className="line">
          <span>التاريخ</span>
          <time dateTime={payment.createdAt}><bdi>{createdText}</bdi></time>
        </div>
        <div className="rule-light" />

        <div className="line">
          <span>{isRefund ? "المريض" : "استلمنا من"}</span>
          <span style={{ fontWeight: 700 }}>{payment.patientName}</span>
        </div>
        {payment.invoiceId ? (
          <div className="line">
            <span>على فاتورة</span>
            <span className="num" dir="ltr">#{payment.invoiceId}</span>
          </div>
        ) : null}
        <div className="line">
          <span>طريقة الدفع</span>
          <span>{payment.method === "transfer" ? "تحويل" : "نقدًا"}</span>
        </div>

        <p className="amount-box">
          {formatMoney(payment.amountMinor, payment.currency)}
        </p>

        {payment.currency !== base ? (
          <>
            <div className="line">
              <span>العملة</span>
              <span>{CURRENCY_LABEL[payment.currency]}</span>
            </div>
            <div className="line">
              <span>{isRefund ? "سعر الصرف المسجّل" : "سعر الصرف يوم الدفع"}</span>
              <span className="num" dir="ltr">{payment.exchangeRate}</span>
            </div>
            <div className="line line-strong">
              <span>المكافئ</span>
              <span>{formatMoney(payment.baseAmountMinor, base)}</span>
            </div>
          </>
        ) : null}

        <ReceiptProvenance paymentId={payment.id} currency={payment.currency} provenance={provenance} compact />

        {payment.note ? (
          <>
            <div className="rule-light" />
            <p className="footer-note">{payment.note}</p>
          </>
        ) : null}

        <div className="sign-row">
          <span>{isRefund ? "سجّله" : "المستلم"}: {payment.createdBy ?? "—"}</span>
          <span>التوقيع: ................</span>
        </div>

        <PrintFooter settings={settings} />
      </div>
    </>
  );
}

async function readLegacyReceipt(id: number, expected?: string) {
  const session = await requireSession();
  if (!session) return null;
  const access = await resolveLiveStaffAccess(session);
  if (!access || !(access.effective["finance.receipts.print_own"] || access.effective["finance.receipts.print_all"])) return null;
  if (session.role === "reception" && !access.effective["finance.clinic_totals.view"] && !expected) return null;
  const payment = await getPayment(id);
  if (!payment || (expected !== undefined && expected !== String(payment.patientId)) || !await canAccessPatient(session, payment.patientId)) return null;
  if (!mayPrintReceipt(session, payment.createdBy, { protectedOwner: access.isOwner,
    own: access.effective["finance.receipts.print_own"], all: access.effective["finance.receipts.print_all"],
  })) return null;
  const [settings, printed, provenance] = await Promise.all([
    getSettingsSafe(), printCount("receipt", id), readReceiptProvenance([id]),
  ]);
  return { payment, settings, printed, provenance: provenance[id] };
}
