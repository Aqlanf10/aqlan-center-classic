import { PrintMetadata, PrintTableFrame } from "@/components/PrintDocument";
import styles from "./lab-dispatch.module.css";
import { DentalArchRow } from "@/components/dental/DentalArchRow";
import { PERMANENT_UPPER, PERMANENT_LOWER, PRIMARY_UPPER, PRIMARY_LOWER } from "@/lib/dental";
import { notFound } from "next/navigation";
import QRCode from "qrcode";
import { getLabOrderById, getSettingsSafe } from "@/lib/db";
import { PrintHeader, PrintFooter } from "@/components/PrintHeader";
import { PrintButton } from "@/components/PrintButton";
import { requireSession } from "@/lib/session";
import { canAccessPatient } from "@/lib/patient-access";
import {
  LAB_IMPRESSION_LABEL,
  LAB_PRIORITY_LABEL,
  LAB_TOOTH_ROLE_META,
  toLabDispatchExternal,
  labDispatchQrPayload,
  labDispatchShadeLines,
} from "@/lib/lab";
import type { LabOrderCustodyDetail } from "@/lib/lab-operations-custody-types";

export const dynamic = "force-dynamic";

/**
 * تذكرة إرسالية معمل تركيبات الأسنان الرسمية — مقاس A4 / A5 قياسي.
 *
 * وثيقة رسمية ترافق الطبعات السريرية أو النماذج الرقمية المرسلة إلى فني
 * ومختبر الأسنان، متضمنة أرقام الأسنان بدقة، درجات لون الخزف ولون الجذع،
 * ومواصفات الإطباق والحدود، مع رمز QR للمطابقة وسند استلام مندوب المعمل.
 */
export default async function LabOrderPrintPage({
  params, searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams?: Promise<{ task?: string | string[]; mode?: string | string[] }>;
}) {
  const {id: rawId} = await params;
  const orderId = Number(rawId);
  if (!Number.isSafeInteger(orderId) || orderId <= 0) notFound();
  const resolvedSearch = await searchParams;
  const task = resolvedSearch?.task;
  const rawMode = typeof resolvedSearch?.mode === "string" ? resolvedSearch.mode : "";
  const mode: "dispatch" | "label" | "handover" = rawMode === "label" ? "label" : rawMode === "handover" ? "handover" : "dispatch";

  type PrintContext = {
    order: ReturnType<typeof toLabDispatchExternal>;
    settings: Awaited<ReturnType<typeof getSettingsSafe>>;
    custody: LabOrderCustodyDetail | null;
  };
  async function readPrint(): Promise<PrintContext> {
    if (task !== undefined) {
      if (typeof task !== "string" || !/^[1-9][0-9]{0,9}$/.test(task) || Number(task)>2147483647) notFound();
      const {selectRequestStaffEnvelope} = await import("@/lib/staff-session-admission");
      const selected = await selectRequestStaffEnvelope();
      if (selected.kind !== "canonical") notFound();
      const {readTaskDispatch} = await import("@/lib/lab-task-dispatch");
      const res = await readTaskDispatch(selected.handle,Number(task),orderId).catch(()=>notFound());
      return { order: res.order, settings: res.settings, custody: null };
    }
    try {
      const {selectRequestStaffEnvelope} = await import("@/lib/staff-session-admission");
      const selected = await selectRequestStaffEnvelope();
      if (selected.kind === "denied") notFound();
      if (selected.kind === "canonical") {
        const {readCanonicalLabPrintContext} = await import("@/lib/canonical-lab-reads");
        const ctx = await readCanonicalLabPrintContext(selected.handle, orderId, {
          includeCustody: mode !== "dispatch",
          requireClinicalSheet: mode === "dispatch",
        }).catch(() => null);
        if (!ctx) notFound();
        return ctx;
      }
    } catch {
      // Unit tests without Next.js request context fall through cleanly to legacy mock session.
    }
    const session = await requireSession();
    const allowedLegacy = mode === "dispatch"
      ? Boolean(session && (session.role === "admin" || session.role === "doctor"))
      : Boolean(session && ["admin", "doctor", "reception"].includes(session.role));
    if (!allowedLegacy || !session) notFound();
    const internalOrder = await getLabOrderById(orderId);
    if (!internalOrder || !(await canAccessPatient(session, internalOrder.patientId).catch(() => false))) notFound();
    const settings = await getSettingsSafe();
    let custody: LabOrderCustodyDetail | null = null;
    if (mode !== "dispatch") {
      try {
        const [{ getPool }, { getLabOrderCustodyDetailOn }] = await Promise.all([
          import("@/lib/db"),
          import("@/lib/lab-operations-custody"),
        ]);
        custody = await getLabOrderCustodyDetailOn(getPool(), orderId);
      } catch {
        custody = null;
      }
    }
    return { order: toLabDispatchExternal(internalOrder,settings), settings, custody };
  }
  const {order, settings, custody} = await readPrint();
  const toothMap = Object.fromEntries(order.teeth.map(({ code, role }) => [code, role]));
  const selectedTeethCodes = order.teeth.map(({ code }) => code);
  const qrPayload = labDispatchQrPayload(order);

  let qrCodeDataUrl = "";
  try {
    qrCodeDataUrl = await QRCode.toDataURL(qrPayload, {
      errorCorrectionLevel: "M",
      margin: 1,
      width: 140,
      color: { dark: "#0f172a", light: "#ffffff" },
    });
  } catch {
    // fallback
  }

  const priorityInfo = order.priority ? LAB_PRIORITY_LABEL[order.priority] : { label: "غير محدد" };
  const impressionLabel = order.impressionType ? LAB_IMPRESSION_LABEL[order.impressionType] : "غير محدد";

  const upperTeeth = PERMANENT_UPPER;
  const lowerTeeth = PERMANENT_LOWER;

  const primaryArches = [
    { label: "الأسنان اللبنية — الفك العلوي", teeth: PRIMARY_UPPER },
    { label: "الأسنان اللبنية — الفك السفلي", teeth: PRIMARY_LOWER },
  ];
  const hasPrimaryTeeth = primaryArches.some((arch) => arch.teeth.some((code) => selectedTeethCodes.includes(code)));

  if (mode === "label") {
    const stageSummary = custody?.currentFinalReceived
      ? "نهائي جاهز للتركيب"
      : custody?.currentTryInReceived
        ? "قطعة تجربة"
        : custody?.requiresTryIn === false
          ? "بدون تجربة (نهائي مباشر)"
          : "قيد التجهيز / عند المعمل";
    return (
      <>
        <PrintButton />
        <div className={`sheet sheet-a4 ${styles.sheet}`} dir="rtl" data-testid="lab-bag-label-print">
          <div style={{ maxWidth: "105mm", margin: "8mm auto", border: "2px solid #0f172a", borderRadius: "4mm", padding: "5mm", backgroundColor: "#ffffff" }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", borderBottom: "1px dashed #cbd5e1", paddingBottom: "3mm", marginBottom: "3mm" }}>
              <div>
                <div style={{ fontSize: "9pt", color: "#475569", fontWeight: "bold" }}>ملصق كيس وحقيبة عمل المعمل</div>
                <div dir="ltr" style={{ fontSize: "20pt", fontWeight: 900, color: "#0f172a", fontFamily: "monospace" }}>{order.reference}</div>
              </div>
              {qrCodeDataUrl ? <img className="print-watermark-protected" src={qrCodeDataUrl} alt={order.reference} style={{ width: "22mm", height: "22mm" }} /> : null}
            </div>
            <div style={{ display: "grid", gap: "1.8mm", fontSize: "9.5pt", color: "#1e293b" }}>
              <div><strong>المرحلة / الدورة:</strong> {stageSummary} (دورة #{custody?.currentCycleNo ?? 1})</div>
              <div><strong>الأولوية:</strong> {priorityInfo.label} · <strong>الاستحقاق:</strong> <span dir="ltr">{order.dueDate}</span></div>
            </div>
            <div style={{ marginTop: "3mm", paddingTop: "2mm", borderTop: "1px solid #e2e8f0", fontSize: "7.5pt", color: "#64748b", textAlign: "center" }}>
              نسخة للمعمل تُطابق بمرجع الطلب. تفاصيل التخزين والمريض في سجل العيادة فقط.
            </div>
          </div>
        </div>
      </>
    );
  }

  if (mode === "handover") {
    return (
      <>
        <PrintButton />
        <div className={`sheet sheet-a4 ${styles.sheet}`} dir="rtl" data-testid="lab-handover-receipt-print">
          <PrintHeader settings={settings} title={`إيصال تسليم حيازة قطعة معمل — ${order.reference}`} />
          <div style={{ margin: "2mm 0 3mm", padding: "2.5mm 3mm", border: "1px solid #f59e0b", backgroundColor: "#fffbeb", borderRadius: "2mm", fontSize: "8.5pt", fontWeight: "bold", color: "#92400e", textAlign: "center" }}>
            إيصال تسليم حيازة فني — لا يُعدّ سند قبض أو صرف مالي ولا ينشئ قيدًا محاسبيًا
          </div>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "4mm", marginBottom: "3mm", fontSize: "8.5pt" }}>
            <div style={{ display: "grid", gap: "1mm" }}>
              <div><strong>رقم الطلب:</strong> <span dir="ltr" style={{ fontFamily: "monospace", fontWeight: 900 }}>{order.reference}</span></div>
              <div>نسخة للمعمل. تفاصيل الحيازة والملاحظات في سجل العيادة فقط.</div>
            </div>
            {qrCodeDataUrl ? <img className="print-watermark-protected" src={qrCodeDataUrl} alt={order.reference} style={{ width: "22mm", height: "22mm" }} /> : null}
          </div>

          <PrintTableFrame>
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "8pt" }}>
              <thead>
                <tr style={{ backgroundColor: "#f1f5f9" }}>
                  <th style={{ border: "1px solid #cbd5e1", padding: "1.5mm" }}>الدورة</th>
                  <th style={{ border: "1px solid #cbd5e1", padding: "1.5mm" }}>المرحلة</th>
                  <th style={{ border: "1px solid #cbd5e1", padding: "1.5mm" }}>الحالة</th>
                  <th style={{ border: "1px solid #cbd5e1", padding: "1.5mm" }}>التاريخ (UTC)</th>
                </tr>
              </thead>
              <tbody>
                {(custody?.handoffs ?? []).length === 0 ? (
                  <tr>
                    <td colSpan={4} style={{ border: "1px solid #cbd5e1", padding: "3mm", textAlign: "center", color: "#64748b" }}>
                      لا توجد حركات حيازة مسجّلة بعد لهذا الطلب.
                    </td>
                  </tr>
                ) : (
                  custody!.handoffs.map((h) => (
                    <tr key={h.id}>
                      <td style={{ border: "1px solid #cbd5e1", padding: "1.5mm", textAlign: "center" }}>#{h.cycleNo}</td>
                      <td style={{ border: "1px solid #cbd5e1", padding: "1.5mm", fontWeight: "bold" }}>{h.stageLabelAr}</td>
                      <td style={{ border: "1px solid #cbd5e1", padding: "1.5mm" }}>
                        {h.applicability === "not_applicable" ? "لا ينطبق" : "موثّق"}
                      </td>
                      <td style={{ border: "1px solid #cbd5e1", padding: "1.5mm" }}>
                        <span dir="ltr">{h.occurredAt.slice(0, 16).replace("T", " ")}</span>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </PrintTableFrame>
          <div style={{ marginTop: "6mm", display: "grid", gridTemplateColumns: "1fr 1fr", gap: "6mm", fontSize: "8.5pt" }}>
            <div style={{ border: "1px solid #cbd5e1", borderRadius: "2mm", padding: "3mm" }}>
              توقيع المسلّم (العيادة / الممرضة): ...............................
            </div>
            <div style={{ border: "1px solid #cbd5e1", borderRadius: "2mm", padding: "3mm" }}>
              توقيع المستلم / مندوب المعمل: ...............................
            </div>
          </div>
          <PrintFooter settings={settings} />
        </div>
      </>
    );
  }

  return (
    <>
      <PrintButton />
      <div
        className={`sheet sheet-a4 ${styles.sheet}`} dir="rtl"
      >
        <PrintHeader
          settings={settings}
          title="تذكرة إرسالية معمل تركيبات وتعويضات الأسنان"
        />
        <div style={{ textAlign: "center", marginTop: "1mm", marginBottom: "2mm", fontSize: "8pt", lineHeight: 1.5, color: "#64748b" }}>
          Dental Laboratory Dispatch · {order.reference}
        </div>

        {/* Shared compact identity; the external DTO and reference-only QR stay unchanged. */}
        <div className="print-lab-metadata">
          <div>
            <PrintMetadata>
              <div className="line"><span>مرجع الطلب:</span><strong dir="ltr">{order.reference}</strong></div>
              {order.patientName ? <div className="line"><span>اسم المريض: </span><strong>{order.patientName}</strong></div> : null}
              <div className={styles.labIdentity}><span>المختبر: </span><strong>{order.labName}</strong>{order.labPhone ? <span dir="ltr" style={{ marginRight: "2mm", fontSize: "8pt" }}>({order.labPhone})</span> : null}</div>
              <div className="line"><span>الطبيب المعالج: </span><strong>{order.doctorName || "غير محدد"}</strong></div>
              <div className="line"><span>تاريخ الإرسال: </span><strong dir="ltr" className={styles.date}>{order.sentDate}</strong></div>
              <div className="line"><span>التسليم المطلوب: </span><strong dir="ltr" className={styles.date} style={{ color: "#b91c1c" }}>{order.dueDate}</strong></div>
            </PrintMetadata>
            <p className="footer-note">تُطابق الإرسالية داخل العيادة بهذا المرجع.</p>
          </div>
          {/* باركود QR ودرجة الأولوية */}
          <div style={{ display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center" }}>
            {qrCodeDataUrl ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img className="print-watermark-protected" src={qrCodeDataUrl} alt={`مرجع الطلب ${order.reference}`} style={{ width: "65px", height: "65px", borderRadius: "4px" }} />
            ) : null}
            <span
              style={{
                marginTop: "1.5mm",
                padding: "1mm 2.5mm",
                borderRadius: "3mm",
                fontSize: "7.5pt",
                fontWeight: "900",
                backgroundColor: order.priority === "rush" || order.priority === "urgent" ? "#fee2e2" : "#f1f5f9",
                color: order.priority === "rush" || order.priority === "urgent" ? "#991b1b" : "#334155",
                border: "1px solid currentColor",
              }}
            >
              {priorityInfo.label}
            </span>
          </div>
        </div>

        <div role="note" style={{ marginTop: "3mm", padding: "3mm", border: "2px solid #b45309", backgroundColor: "#fffbeb", fontSize: "9pt" }}>
          <strong>مراجعة فنية مطلوبة قبل الإرسال والتنفيذ</strong>
          <ul style={{ margin: "1mm 0 0", paddingInlineStart: "5mm" }}>
            {order.reviewWarnings.map((warning) => <li key={warning}>{warning}</li>)}
          </ul>
        </div>

        {/* جدول المواصفات الفنية للعمل */}
        <div style={{ marginTop: "4mm" }}>
          <h3 style={{ fontSize: "10pt", fontWeight: "900", color: "#0f172a", marginBottom: "1.5mm" }}>
            المواصفات الفنية للتعويضات السنية
          </h3>
          <PrintTableFrame><table
            style={{
              width: "100%",
              borderCollapse: "collapse",
              border: "1px solid #cbd5e1",
              fontSize: "9pt",
            }}
          >
            <tbody>
              <tr style={{ backgroundColor: "#f8fafc", borderBottom: "1px solid #e2e8f0" }}>
                <td style={{ padding: "2.5mm 3mm", fontWeight: "bold", width: "22%", color: "#475569" }}>
                  نوع العمل والتركيبة:
                </td>
                <td style={{ padding: "2.5mm 3mm", fontWeight: "900", fontSize: "10pt", color: "#0369a1" }}>
                  {order.workType}
                </td>
                <td style={{ padding: "2.5mm 3mm", fontWeight: "bold", width: "18%", color: "#475569" }}>
                  نوع الطبعة:
                </td>
                <td style={{ padding: "2.5mm 3mm", fontWeight: "bold", color: "#334155" }}>
                  {impressionLabel}
                </td>
              </tr>
              <tr style={{ borderBottom: "1px solid #e2e8f0" }}>
                <td style={{ padding: "2.5mm 3mm", fontWeight: "bold", color: "#475569" }}>
                  اللون العام (Shade):
                </td>
                <td style={{ padding: "2.5mm 3mm", fontWeight: "900", fontSize: "11pt", color: "#0f172a" }}>
                  {order.shade ? (
                    <span style={{ padding: "1mm 3mm", backgroundColor: "#fef3c7", border: "1px solid #f59e0b", borderRadius: "3px" }}>
                      {order.shade}
                    </span>
                  ) : (
                    "غير محدد"
                  )}
                </td>
                <td style={{ padding: "2.5mm 3mm", fontWeight: "bold", color: "#475569" }}>
                  لون الجذع (Stump Shade):
                </td>
                <td style={{ padding: "2.5mm 3mm", fontWeight: "bold", color: "#334155" }}>
                  {order.stumpShade ? (
                    <span style={{ padding: "1mm 2.5mm", backgroundColor: "#f1f5f9", borderRadius: "3px" }}>
                      {order.stumpShade}
                    </span>
                  ) : (
                    "غير محدد"
                  )}
                </td>
              </tr>
              <tr style={{ borderBottom: "1px solid #e2e8f0" }}>
                <td style={{ padding: "2.5mm 3mm", fontWeight: "bold", color: "#475569" }}>
                  الأسنان المشمولة (FDI):
                </td>
                <td colSpan={3} style={{ padding: "2.5mm 3mm", fontWeight: "900", color: "#0f172a" }}>
                  {selectedTeethCodes.length > 0 ? (
                    <div style={{ display: "flex", gap: "2mm", flexWrap: "wrap", alignItems: "center" }}>
                      {selectedTeethCodes.map((code) => {
                        const role = toothMap[code];
                        const meta = role ? LAB_TOOTH_ROLE_META[role] : null;
                        return (
                          <span
                            key={code}
                            style={{
                              padding: "1mm 2.5mm",
                              backgroundColor: "#e0f2fe",
                              border: "1px solid #38bdf8",
                              borderRadius: "4px",
                              fontSize: "9pt",
                            }}
                          >
                            <strong>#{code}</strong> ({meta?.label || "دور غير محدد"})
                          </span>
                        );
                      })}
                      <span style={{ fontSize: "8pt", color: "#64748b", marginRight: "2mm" }}>
                        (الإجمالي: {selectedTeethCodes.length} أسنان)
                      </span>
                    </div>
                  ) : (
                    "غير محدد — راجع نطاق العمل قبل التنفيذ"
                  )}
                </td>
              </tr>
            </tbody>
          </table></PrintTableFrame>
        </div>

        {order.shadeSpecification?.teeth.length ? <section className={styles.shades} aria-label="ألوان مناطق الأسنان">
          <h3>ألوان مناطق الأسنان — حسب الدليل الفعلي</h3>
          {labDispatchShadeLines(order).map((line, index) => <p key={index}>{line}</p>)}
        </section> : null}

        {/* المخطط السني المرئي المبسط للطباعة */}
        <div
          className="print-watermark-protected"
          style={{
            marginTop: "4mm",
            padding: "3mm",
            border: "1px solid #cbd5e1",
            borderRadius: "3mm",
            backgroundColor: "#f8fafc",
          }}
        >
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "2mm" }}>
            <span style={{ fontWeight: "bold", fontSize: "8.5pt", color: "#334155" }}>
              مخطط الأسنان السريري لترتيب الجسور والتيجان (FDI Two-Digit Chart)
            </span>
            <span style={{ fontSize: "7.5pt", color: "#64748b" }}>
              الأسنان المحددة موضحة بلون مميز
            </span>
          </div>

          {/* الفك العلوي */}
          <DentalArchRow teeth={upperTeeth} style={{ display: "flex", justifyContent: "center", gap: "1mm", marginBottom: "1.5mm" }} renderTooth={(tooth) => {
              const isSelected = selectedTeethCodes.includes(tooth);
              return (
                <div
                  key={tooth}
                  style={{
                    width: "20px",
                    height: "22px",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    fontSize: "7.5pt",
                    fontWeight: isSelected ? "900" : "500",
                    backgroundColor: isSelected ? "#0284c7" : "#ffffff",
                    color: isSelected ? "#ffffff" : "#64748b",
                    border: isSelected ? "1.5px solid #0369a1" : "1px solid #cbd5e1",
                    borderRadius: "3px",
                  }}
                >
                  {tooth}
                </div>
              );
            }} />

          {/* خط منتصف الإطباق */}
          <div className="lab-occlusal-divider" style={{ height: "1px", backgroundColor: "#cbd5e1", margin: "1mm 5%", width: "auto" }} />

          {/* الفك السفلي */}
          <DentalArchRow teeth={lowerTeeth} style={{ display: "flex", justifyContent: "center", gap: "1mm", marginTop: "1.5mm" }} renderTooth={(tooth) => {
              const isSelected = selectedTeethCodes.includes(tooth);
              return (
                <div
                  key={tooth}
                  style={{
                    width: "20px",
                    height: "22px",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    fontSize: "7.5pt",
                    fontWeight: isSelected ? "900" : "500",
                    backgroundColor: isSelected ? "#0284c7" : "#ffffff",
                    color: isSelected ? "#ffffff" : "#64748b",
                    border: isSelected ? "1.5px solid #0369a1" : "1px solid #cbd5e1",
                    borderRadius: "3px",
                  }}
                >
                  {tooth}
                </div>
              );
            }} />
          {hasPrimaryTeeth && primaryArches.map((arch) => (
            <section key={arch.label} aria-label={arch.label} style={{ marginTop: "2mm", breakInside: "avoid" }}>
              <div style={{ textAlign: "center", fontSize: "8pt", color: "#475569", marginBottom: "1mm" }}>{arch.label}</div>
              <DentalArchRow teeth={arch.teeth} label={arch.label} style={{ display: "flex", justifyContent: "center", gap: "1mm" }} renderTooth={(tooth) => {
                  const isSelected = selectedTeethCodes.includes(tooth);
                  return (
                    <div
                      key={tooth}
                      data-primary-tooth={tooth}
                      data-selected={isSelected}
                      style={{
                        width: "20px", height: "22px", display: "flex", alignItems: "center", justifyContent: "center",
                        fontSize: "7.5pt", fontWeight: isSelected ? "900" : "500",
                        backgroundColor: isSelected ? "#0284c7" : "#ffffff",
                        color: isSelected ? "#ffffff" : "#64748b",
                        border: isSelected ? "1.5px solid #0369a1" : "1px solid #cbd5e1", borderRadius: "3px",
                      }}
                    >
                      {tooth}
                    </div>
                  );
                }} />
            </section>
          ))}
        </div>

        <section className={styles.closing}>
        {/* توقيعات الطبيب ومندوب المعمل */}
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "1fr 1fr",
            gap: "5mm",
            marginTop: "6mm",
            paddingTop: "4mm",
            borderTop: "1px dashed #cbd5e1",
          }}
        >
          {/* توقيع الطبيب المعالج */}
          <div
            style={{
              border: "1px solid #e2e8f0",
              borderRadius: "2mm",
              padding: "3mm",
              backgroundColor: "#f8fafc",
            }}
          >
            <p style={{ fontWeight: "bold", fontSize: "8.5pt", color: "#334155", margin: 0 }}>
              توقيع وختم الطبيب المعالج:
            </p>
            <div style={{ height: "14mm" }} />
            <div style={{ borderTop: "1px solid #cbd5e1", paddingTop: "1mm", fontSize: "8pt", color: "#64748b" }}>
              {order.doctorName || "غير محدد"} · التاريخ: <span dir="ltr" className={styles.date}>{order.sentDate}</span>
            </div>
          </div>

          {/* إشعار استلام مندوب المختبر */}
          <div
            style={{
              border: "1px solid #e2e8f0",
              borderRadius: "2mm",
              padding: "3mm",
              backgroundColor: "#f8fafc",
            }}
          >
            <p style={{ fontWeight: "bold", fontSize: "8.5pt", color: "#334155", margin: 0 }}>
              إقرار استلام مندوب المعمل:
            </p>
            <div style={{ height: "14mm" }} />
            <div style={{ borderTop: "1px solid #cbd5e1", paddingTop: "1mm", fontSize: "8pt", color: "#64748b" }}>
              اسم المستلم: ............................... التوقيع: .....................
            </div>
          </div>
        </div>

        <div style={{ marginTop: "3mm", textAlign: "center", fontSize: "7.5pt", color: "#64748b", fontStyle: "italic" }}>
          * يُعاد إرسال هذه التذكرة مع العمل المنجز لمطابقتها سريرياً قبل التسليم النهائي للمريض.
        </div>

        <PrintFooter settings={settings} />
        </section>
      </div>
    </>
  );
}
