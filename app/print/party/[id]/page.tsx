import { selectRequestStaffEnvelope } from "@/lib/staff-session-admission";
import { runCanonicalReadSnapshot } from "@/lib/canonical-read-snapshot";
import { PrintMetadata, PrintTableFrame } from "@/components/PrintDocument";
import { notFound } from "next/navigation";
import { getPartyWith, getSettingsWith, partyStatementWith, getParty, getSettingsSafe, partyStatement } from "@/lib/db";
import { EXPENSE_CATEGORY_LABEL, PARTY_KIND_LABEL } from "@/lib/expenses";
import { CURRENCY_LABEL, formatMoney } from "@/lib/money";
import { partyStatementNetMinor, partyStatementUnlinkedPaidMinor } from "@/lib/party-statement";
import { friendlyDateLong } from "@/lib/reminders";
import { PrintHeader, PrintFooter } from "@/components/PrintHeader";
import { PrintButton } from "@/components/PrintButton";
import { canViewMoney } from "@/lib/roles";
import { restrictedRouteAllowed } from "@/lib/role-routes";
import { requireSession } from "@/lib/session";

export const dynamic = "force-dynamic";

/**
 * كشف حساب جهة — مختبر أو مورّد (أو طبيب لسندات صرف عمولته).
 *
 * الورقة التي تُسلَّم لصاحب المختبر آخر الشهر: كل التزامٍ بتاريخه وما سُدّد منه
 * وما بقي، وكل سند صرفٍ برقمه — ثم الإجمالي لكل عملةٍ بسطرها، وسطرا توقيع
 * للطرفين. لا رقمٌ واحد يمزج الريال بالسعودي بالدولار.
 */
export default async function PartyStatementPrintPage({ params }: { params: Promise<{ id: string }> }) {
  const id = Number((await params).id);
  if (!Number.isSafeInteger(id) || id <= 0) notFound();
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") notFound();
  const document = selected.kind === "canonical"
    ? await runCanonicalReadSnapshot(selected.handle, "read:parties.directory", async (q, scope) => {
        if (!scope.isProtectedOwner() && (scope.role === "reception" || !scope.granted("finance.suppliers.view"))) return null;
        const party = await getPartyWith(q, id);
        if (!party) return null;
        return { party, statement: await partyStatementWith(q, id), settings: await getSettingsWith(q) };
      }, { errorPrefix: "STAFF_READ", maxBytes: 8 * 1024 * 1024 }).catch(() => null)
    : await readLegacyPartyPrint(id);
  if (!document) notFound();
  const { party, statement, settings } = document;

  const { payables, expenses, totals } = statement;
  // الأقدم أولًا في الورقة: الكشف يُقرأ كدفترٍ من أوّله إلى رصيده.
  const payablesAsc = [...payables].reverse();
  const expensesAsc = [...expenses].reverse();

  return (
    <>
      <PrintButton />
      <div className="sheet sheet-a4">
        <PrintHeader settings={settings} title="كشف حساب جهة" />

        <PrintMetadata><div className="line">
          <span>الجهة</span>
          <span style={{ fontWeight: 700 }}>{party.name} — {PARTY_KIND_LABEL[party.kind]}</span>
        </div>
        {party.phone ? (
          <div className="line">
            <span>الهاتف</span>
            <span className="num" dir="ltr">{party.phone}</span>
          </div>
        ) : null}</PrintMetadata>
        <div className="rule" />

        <p style={{ fontSize: "10pt", fontWeight: 700, margin: "2mm 0" }}>الالتزامات (فواتير وأعمال)</p>
        <PrintTableFrame><table className="items">
          <thead>
            <tr>
              <th>التاريخ</th><th>البيان</th><th className="num">المبلغ</th>
              <th className="num">المسدَّد</th><th className="num">المتبقي</th>
            </tr>
          </thead>
          <tbody>
            {payablesAsc.length === 0 ? (
              <tr><td colSpan={5}>لا التزامات مسجّلة</td></tr>
            ) : payablesAsc.map((row) => (
              <tr key={row.id}>
                <td>{friendlyDateLong(row.createdAt.slice(0, 10))}</td>
                <td>
                  {row.description}
                  {row.labOrderId ? " (أمر مختبر)" : ""}
                  {row.dueDate ? ` — يستحق ${friendlyDateLong(row.dueDate)}` : ""}
                </td>
                <td className="num">{formatMoney(row.amountMinor, row.currency)}</td>
                <td className="num">{formatMoney(row.settledMinor, row.currency)}</td>
                <td className="num">{formatMoney(row.remainingMinor, row.currency)}</td>
              </tr>
            ))}
          </tbody>
        </table></PrintTableFrame>

        <p style={{ fontSize: "10pt", fontWeight: 700, margin: "5mm 0 2mm" }}>سندات الصرف</p>
        <PrintTableFrame><table className="items">
          <thead>
            <tr>
              <th>السند</th><th>التاريخ</th><th>البند</th><th className="num">المبلغ</th>
            </tr>
          </thead>
          <tbody>
            {expensesAsc.length === 0 ? (
              <tr><td colSpan={4}>لم يُصرف شيء</td></tr>
            ) : expensesAsc.map((row) => (
              <tr key={row.id}>
                <td dir="ltr">{row.voucherNumber}</td>
                <td>{friendlyDateLong(row.createdAt.slice(0, 10))}</td>
                <td>
                  {row.reversalOfId !== null ? "إبطال سند" : EXPENSE_CATEGORY_LABEL[row.category] ?? row.category}
                  {(row.payableId === null || !row.payableExists) && row.reversalOfId === null
                    ? row.allocatedPaidMinor === 0 ? " — على الحساب"
                      : partyStatementUnlinkedPaidMinor(row) === 0 ? " — تسوية التزامات"
                        : ` — منه على الحساب ${formatMoney(partyStatementUnlinkedPaidMinor(row), row.currency)}`
                    : ""}
                </td>
                <td className="num">{formatMoney(row.amountMinor, row.currency)}</td>
              </tr>
            ))}
          </tbody>
        </table></PrintTableFrame>

        <div style={{ marginTop: "5mm" }}>
          {totals.length === 0 ? (
            <div className="line line-strong"><span>الحساب</span><span>لا حركات</span></div>
          ) : totals.map((bucket) => (
            <div key={bucket.currency} style={{ marginBottom: totals.length > 1 ? "3mm" : 0 }}>
              {totals.length > 1 ? (
                <p style={{ fontSize: "10pt", fontWeight: 700, margin: "2mm 0" }}>
                  {CURRENCY_LABEL[bucket.currency]}
                </p>
              ) : null}
              <div className="line">
                <span>إجمالي الالتزامات</span>
                <span className="num">{formatMoney(bucket.owedMinor, bucket.currency)}</span>
              </div>
              {bucket.openingOwedMinor ? (
                <div className="line">
                  <span>منها رصيدٌ سابق لبدء النظام (افتتاحي)</span>
                  <span className="num">{formatMoney(bucket.openingOwedMinor, bucket.currency)}</span>
                </div>
              ) : null}
              {bucket.openingAdvanceMinor ? (
                <div className="line">
                  <span>رصيدٌ مقدَّم سابق لنا عند الجهة (يُنقص ما علينا)</span>
                  <span className="num">{formatMoney(bucket.openingAdvanceMinor, bucket.currency)}</span>
                </div>
              ) : null}
              <div className="line">
                <span>المسدَّد من الالتزامات</span>
                <span className="num">{formatMoney(bucket.settledMinor, bucket.currency)}</span>
              </div>
              <div className="line">
                <span>المصروف فعلًا بهذه العملة</span>
                <span className="num">{formatMoney(bucket.paidMinor, bucket.currency)}</span>
              </div>
              {bucket.unlinkedPaidMinor !== 0 ? (
                <div className="line">
                  <span>منه دفعات على الحساب (غير مربوطة بفاتورة)</span>
                  <span className="num">{formatMoney(bucket.unlinkedPaidMinor, bucket.currency)}</span>
                </div>
              ) : null}
              <div className="line line-strong">
                <span>{partyStatementNetMinor(bucket) < 0 ? "رصيد لنا عند الجهة" : "المتبقي علينا"}</span>
                <span className="num">{formatMoney(Math.abs(partyStatementNetMinor(bucket)), bucket.currency)}</span>
              </div>
            </div>
          ))}
        </div>

        <p className="footer-note" style={{ marginTop: "4mm" }}>
          المسدَّد والمتبقي بعملة الالتزام نفسه وبسعر صرف يوم الدفع — لا يتغيّر بتغيّر سعر اليوم.
        </p>

        <div className="sign-row">
          <span>عن العيادة: ................</span>
          <span>عن {PARTY_KIND_LABEL[party.kind]}: ................</span>
        </div>

        <PrintFooter settings={settings} />
      </div>
    </>
  );
}

async function readLegacyPartyPrint(id: number) {
  const session = await requireSession();
  if (!session || session.role === "reception" || !canViewMoney(session.role)) return null;
  if (!restrictedRouteAllowed(session.role, `/print/party/${id}`, "GET", session.financeAccess)) return null;
  const [party, statement, settings] = await Promise.all([getParty(id), partyStatement(id), getSettingsSafe()]);
  return party ? { party, statement, settings } : null;
}
