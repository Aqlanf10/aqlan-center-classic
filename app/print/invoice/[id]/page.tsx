import { selectRequestStaffEnvelope } from "@/lib/staff-session-admission";
import { readCanonicalInvoicePrint } from "@/lib/canonical-invoice-reads";
import { PrintMetadata, PrintTableFrame } from "@/components/PrintDocument";
import { notFound } from "next/navigation";
import { CLINIC_TIME_ZONE, getInvoice, getPatient, getSettingsSafe, printCount } from "@/lib/db";
import { formatMoney, isCurrency } from "@/lib/money";
import { formatClinicDate } from "@/lib/clinic-clock";
import { invoiceWhatsAppSummaryText, toWhatsAppNumber, whatsAppDirectLink } from "@/lib/reminders";
import { PrintHeader, PrintFooter } from "@/components/PrintHeader";
import { PrintButton, ReprintMark } from "@/components/PrintButton";
import { requireSession } from "@/lib/session";
import { hasLiveCapability } from "@/lib/staff-access-server";

export const dynamic = "force-dynamic";

/** الفاتورة — ورقة A4 كاملة لأنها تحمل بنودًا وقد تُحفظ في ملف المريض. */
export default async function InvoicePage({ params }: { params: Promise<{ id: string }> }) {
  const id = Number((await params).id);
  if (!Number.isSafeInteger(id) || id <= 0) notFound();
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") notFound();
  const document = selected.kind === "canonical"
    ? await readCanonicalInvoicePrint(selected.handle, id).catch(() => null)
    : await readLegacyInvoicePrint(id);
  if (!document) notFound();
  const { invoice, settings, patient, printed } = document;
  const base = isCurrency(invoice.baseCurrency) ? invoice.baseCurrency : "YER";
  const net = Math.max(0, invoice.totalMinor - invoice.discountMinor);
  const waNumber = patient?.phone ? toWhatsAppNumber(patient.phone) : null;
  const waText = invoiceWhatsAppSummaryText({
    patientName: invoice.patientName,
    invoiceNumber: invoice.invoiceNumber,
    netAmountText: formatMoney(net, base),
    clinicName: settings["clinic.name"],
    clinicPhone: settings["clinic.phone"],
  });

  return (
    <>
      <div style={{ display: "flex", gap: "8px", alignItems: "center", justifyContent: "flex-start", marginBottom: "8px" }} className="no-print">
        <PrintButton docType="invoice" docId={id} />
        {waNumber && whatsAppDirectLink(waNumber, waText) ? (
          <a
            href={whatsAppDirectLink(waNumber, waText) ?? undefined}
            target="_blank"
            rel="noopener noreferrer"
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: "6px",
              background: "#16a34a",
              color: "#ffffff",
              padding: "6px 14px",
              borderRadius: "10px",
              fontSize: "12px",
              fontWeight: 700,
              textDecoration: "none",
            }}
          >
            📲 إرسال الفاتورة عبر واتساب
          </a>
        ) : null}
      </div>
      <ReprintMark printed={printed > 0} />
      <div className="sheet sheet-a4">
        <PrintHeader settings={settings} title="فاتورة" />

        <PrintMetadata><div className="line">
          <span>رقم الفاتورة</span>
          <span className="num" dir="ltr">{invoice.invoiceNumber}</span>
        </div>
        <div className="line">
          <span>المريض</span>
          <span style={{ fontWeight: 700 }}>{invoice.patientName}</span>
        </div>
        <div className="line">
          <span>التاريخ</span>
          <span>{formatClinicDate(invoice.createdAt, CLINIC_TIME_ZONE)}</span>
        </div></PrintMetadata>
        {invoice.status === "cancelled" ? (
          <p className="amount-box" style={{ borderStyle: "dashed" }}>ملغاة</p>
        ) : null}

        <div className="rule" />

        <PrintTableFrame><table className="items">
          <thead>
            <tr>
              <th>البند</th>
              <th className="num">الكمية</th>
              <th className="num">السعر</th>
              <th className="num">الإجمالي</th>
            </tr>
          </thead>
          <tbody>
            {invoice.items.map((item) => (
              <tr key={item.id}>
                <td>{item.description}{item.toothCode != null ? <div className="invoice-tooth-site">
                  سن {item.toothCode}{item.surfaces ? <> — أسطح <bdi>{item.surfaces}</bdi></> : null}
                </div> : null}</td>
                <td className="num" dir="ltr">{item.quantity}</td>
                <td className="num">{formatMoney(item.unitPriceMinor, base)}</td>
                <td className="num">{formatMoney(item.totalMinor, base)}</td>
              </tr>
            ))}
          </tbody>
        </table></PrintTableFrame>

        <div style={{ marginTop: "4mm" }}>
          <div className="line">
            <span>الإجمالي قبل الخصم</span>
            <span className="num">{formatMoney(invoice.totalMinor, base)}</span>
          </div>
          {invoice.discountMinor > 0 ? (
            <div className="line">
              <span>الخصم</span>
              <span className="num">− {formatMoney(invoice.discountMinor, base)}</span>
            </div>
          ) : null}
          <div className="line line-strong">
            <span>الصافي المستحق</span>
            <span className="num">{formatMoney(net, base)}</span>
          </div>
        </div>

        {invoice.note ? (
          <>
            <div className="rule-light" />
            <p className="footer-note">{invoice.note}</p>
          </>
        ) : null}

        <div className="sign-row">
          <span>المحاسب: ................</span>
          <span>المريض: ................</span>
        </div>

        <div className="invoice-document-reference" style={{ marginTop: "6mm", padding: "3mm", border: "1px solid #cbd5e1", borderRadius: "2mm", display: "flex", alignItems: "center", justifyContent: "space-between", background: "#f8fafc" }}>
          <div style={{ fontSize: "8pt", color: "#475569" }}>
            <p style={{ fontWeight: 700, color: "#1e293b", marginBottom: "1mm" }}>بيانات الفاتورة</p>
            <p>مرجع الفاتورة: <bdi dir="ltr">{invoice.invoiceNumber}-{id}</bdi></p>
          </div>
        </div>

        <PrintFooter settings={settings} />
      </div>
    </>
  );
}

async function readLegacyInvoicePrint(id: number) {
  const session = await requireSession();
  if (!session || session.role === "reception" || !(await hasLiveCapability(session, "finance.invoices.view"))) return null;
  const invoice = await getInvoice(id);
  if (!invoice) return null;
  const [settings, patient, printed] = await Promise.all([getSettingsSafe(), getPatient(invoice.patientId), printCount("invoice", id)]);
  return { invoice, settings, patient, printed };
}
