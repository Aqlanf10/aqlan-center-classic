import { PrintMetadata, PrintTableFrame } from "@/components/PrintDocument";
import { notFound } from "next/navigation";
import { getPatientFile, getSettingsSafe, ledgerBalancesByCurrency, patientChart, patientLedger, patientPlanCurrencies } from "@/lib/db";
import { PrintHeader } from "@/components/PrintHeader";
import { PrintButton } from "@/components/PrintButton";
import { PatientDossierEndo } from "@/components/PatientDossierEndo";
import { listPatientEndo } from "@/lib/endodontics-db";
import { requireSession } from "@/lib/session";
import { selectRequestStaffEnvelope } from "@/lib/staff-session-admission";
import { canAccessPatient } from "@/lib/patient-access";
import { clinicDateString } from "@/lib/schedule";
import { friendlyDateLong } from "@/lib/reminders";
import {
  ageFromBirthYear,
  ageText,
  GENDER_LABEL,
  parseMedicalAlerts,
  getBloodPressureRisk,
} from "@/lib/patient";
import {
  CONDITION_LABEL,
  STAGE_LABEL,
  toothName,
  toUniversal,
} from "@/lib/dental";
import { CURRENCY_LABEL, CLINIC_BASE_CURRENCY, activeBalanceCurrencies, formatMoney, type Balance, type Currency } from "@/lib/money";
import { CLINIC_ZONE_FALLBACK } from "@/lib/clinicZone";

export const dynamic = "force-dynamic";

// Static, dossier-only print rules. Patient identity stays in escaped React text.
// A real table header repeats and reserves its own height on every printed page.
const DOSSIER_PRINT_STYLES = `
  .dossier-pagination { width: 100%; border-collapse: collapse; table-layout: fixed; }
  .dossier-pagination > thead { display: none; }
  .dossier-pagination > thead > tr > td,
  .dossier-pagination > tbody > tr > td { padding: 0; border: 0; vertical-align: top; }
  @media screen and (max-width: 600px) {
    .dossier-sheet { width: 100%; min-height: 0; overflow-x: auto; }
    .dossier-demographics-grid { grid-template-columns: minmax(0, 1fr) !important; }
    .dossier-demographics-grid > .line { grid-column: 1 !important; }
    .dossier-demographics-grid > .line > span { min-width: 0; overflow-wrap: anywhere; }
    .dossier-demographics-grid > .line > span:first-child { flex-shrink: 0; white-space: nowrap; }
  }
  @media print {
    @page dossier {
      size: A4;
      margin: 8mm 8mm 14mm;
      @bottom-center {
        content: counter(page) " / " counter(pages);
        direction: ltr;
        font: 8pt Arial, sans-serif;
        color: #475569;
      }
    }
    .dossier-sheet { page: dossier; }
    .dossier-pagination > thead,
    .dossier-endo-record > thead { display: table-header-group; }
    .dossier-pagination > tbody > tr,
    .dossier-endo-record > tbody > tr { break-inside: auto; page-break-inside: auto; }
    .dossier-patient-identity {
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto;
      gap: 1mm 4mm;
      padding-bottom: 2mm;
      margin-bottom: 3mm;
      border-bottom: 1px solid #94a3b8;
      font-size: 8pt;
      line-height: 1.4;
      overflow-wrap: anywhere;
    }
    .dossier-patient-identity .identity-number { white-space: nowrap; }
    .dossier-patient-identity .identity-caption { grid-column: 1 / -1; font-size: 7pt; color: #475569; }
  }
`;

/**
 * ملخص الملف السريري للمريض (Clinical Summary) — طباعة A4.
 *
 * نطاق محدود من السجلات الكانونية، وليس كامل ملف التخصصات أو كشف حساب مالي:
 * - البيانات الديموغرافية والتعريفية.
 * - محطة العلامات الحيوية وفصيلة الدم وتقييم ضغط الدم.
 * - التنبيهات الطبية والحساسيات والأمراض المزمنة.
 * - تشريح ومخطط الأسنان وحالات الأسنان الموثقة (FDI و Universal).
 * - سجل الزيارات والإجراءات المنجزة.
 * - الملخص المالي والذمة المتبقية.
 * - توقيع وختم الطبيب المعالج.
 */
export default async function PatientDossierPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") notFound();

  const { id: rawId } = await params;
  const id = Number(rawId);
  if (!Number.isInteger(id) || id <= 0) notFound();

  const today = clinicDateString(new Date(), CLINIC_ZONE_FALLBACK);
  let showFinance: boolean;
  let patientData: Awaited<ReturnType<typeof getPatientFile>>;
  let chartData: Awaited<ReturnType<typeof patientChart>> | null;
  let ledgerData: Awaited<ReturnType<typeof patientLedger>> | null;
  let planCurrencies: Awaited<ReturnType<typeof patientPlanCurrencies>> | null;
  let settings: Awaited<ReturnType<typeof getSettingsSafe>>;
  let endoTreatments: Awaited<ReturnType<typeof listPatientEndo>> | null;

  if (selected.kind === "canonical") {
    const { readCanonicalDossierPrint } = await import("@/lib/canonical-print-reads");
    const canonical = await readCanonicalDossierPrint(selected.handle, id).catch(() => null);
    if (!canonical) notFound();
    patientData = canonical.patientData;
    chartData = canonical.chartData;
    ledgerData = canonical.ledgerData;
    planCurrencies = canonical.planCurrencies;
    settings = canonical.settings;
    endoTreatments = canonical.endoTreatments;
    showFinance = canonical.showFinance;
  } else {
    const session = await requireSession();
    if (!session || (session.role !== "admin" && session.role !== "doctor")) notFound();
    if (!(await canAccessPatient(session, id))) notFound();
    showFinance = await canAccessPatient(session, id, "canViewPatientPayments");
    [patientData, chartData, ledgerData, planCurrencies, settings, endoTreatments] = await Promise.all([
      getPatientFile(id).catch(() => null),
      patientChart(id).catch(() => null),
      showFinance ? patientLedger(id).catch(() => null) : Promise.resolve(null),
      showFinance ? patientPlanCurrencies(id).catch(() => null) : Promise.resolve(null),
      getSettingsSafe(),
      listPatientEndo(id).catch(() => null),
    ]);
  }
  /* (P1-5ب) الموقف المالي بعملاته — بقاعدة كشف الحساب نفسها: الدين بالسعودي يبقى
     سعوديًّا ودفعته تُسوّيه هو، لا رصيدًا يمنيًّا سالبًا. وأي فسادٍ في العملة يُخفي
     الملخص (فشلٌ مغلق) بدل رقمٍ خاطئ مطبوع. */
  let balances: Record<Currency, Balance> | null = null;
  if (ledgerData && planCurrencies) {
    try {
      balances = ledgerBalancesByCurrency(id, ledgerData, planCurrencies);
    } catch {
      balances = null;
    }
  }

  if (!patientData) notFound();

  const { patient, visits } = patientData;
  const age = ageFromBirthYear(patient.birthYear, today);
  const { badges, customNote, vitals } = parseMedicalAlerts(patient.medicalAlert);
  const bpRisk = getBloodPressureRisk(vitals?.bpSystolic, vitals?.bpDiastolic);

  const chartRecords = chartData?.records ?? [];
  const chartSummary = chartData?.summary ?? {
    charted: 0,
    caries: 0,
    planned: 0,
    completed: 0,
    absent: 0,
  };

  return (
    <>
      <PrintButton />
      <style>{DOSSIER_PRINT_STYLES}</style>
      <div className="sheet sheet-a4 dossier-sheet" dir="rtl">
        <table className="dossier-pagination">
          <thead className="dossier-repeating-identity"><tr><td>
            <div className="dossier-patient-identity">
              <strong>المريض: {patient.fullName}</strong>
              <strong className="identity-number">رقم الملف: <bdi dir="ltr">#{patient.patientNumber}</bdi></strong>
              <span className="identity-caption">ملخص سريري · تاريخ الطباعة: {friendlyDateLong(today)}</span>
            </div>
          </td></tr></thead>
          <tbody><tr><td>
        <PrintHeader settings={settings} title="ملخص الملف السريري للمريض (Clinical Summary)" />

        <p data-testid="patient-dossier-scope" style={{ margin: "2mm 0", fontSize: "8pt", color: "#475569" }}>
          يشمل هذا الملخص بيانات المريض والتنبيهات الطبية، وسجل مخطط الأسنان، وأحدث الزيارات، وسجلات علاج الجذور.
          لا يشمل جميع سجلات التخصصات أو المستندات أو تفاصيل الخطة العلاجية.
          الملخص المالي، إن ظهر، يخضع للصلاحيات ولا يغني عن كشف الحساب المالي.
        </p>

        {/* 1. بيانات المريض التعريفية */}
        <>
          <PrintMetadata className="dossier-demographics-grid">
            <div className="line" style={{ margin: 0 }}>
              <span style={{ color: "#64748b" }}>اسم المريض:</span>
              <span style={{ fontWeight: 800, fontSize: "11pt", color: "#0f172a" }}>{patient.fullName}</span>
            </div>
            <div className="line" style={{ margin: 0 }}>
              <span style={{ color: "#64748b" }}>رقم الملف الطبي:</span>
              <span className="num" style={{ fontWeight: 800, color: "#0369a1" }}>#{patient.patientNumber}</span>
            </div>
            <div className="line" style={{ margin: 0 }}>
              <span style={{ color: "#64748b" }}>الجنس والعمر:</span>
              <span>{GENDER_LABEL[patient.gender]} · {ageText(age)}</span>
            </div>
            <div className="line" style={{ margin: 0 }}>
              <span style={{ color: "#64748b" }}>رقم الهاتف:</span>
              <span className="num" dir="ltr">{patient.phone || "—"}</span>
            </div>
            {patient.address && (
              <div className="line" style={{ margin: 0, gridColumn: "span 2" }}>
                <span style={{ color: "#64748b" }}>العنوان:</span>
                <span>{patient.address}</span>
              </div>
            )}
            <div className="line" style={{ margin: 0, gridColumn: "span 2", fontSize: "8.5pt", color: "#64748b" }}>
              <span>تاريخ التسجيل بالمركز:</span>
              <span>{friendlyDateLong(patient.createdAt.slice(0, 10))}</span>
            </div>
          </PrintMetadata>
        </>

        {/* 2. محطة العلامات الحيوية وفصيلة الدم */}
        <div style={{ margin: "3mm 0", border: "1px solid #cbd5e1", borderRadius: "2mm", overflow: "hidden" }}>
          <div style={{ background: "#0f172a", color: "#fff", padding: "1.5mm 3mm", fontSize: "9.5pt", fontWeight: 700 }}>
            🩺 العلامات الحيوية ومؤشرات الخطورة السريرية (Vital Signs)
          </div>
          <div style={{ padding: "2.5mm 3mm", display: "grid", gridTemplateColumns: "repeat(4, 1fr)", gap: "2mm", textAlign: "center" }}>
            <div style={{ borderRight: "1px solid #e2e8f0", paddingRight: "2mm" }}>
              <div style={{ fontSize: "8pt", color: "#64748b" }}>ضغط الدم (BP)</div>
              <div style={{ fontWeight: 800, fontSize: "11pt", color: bpRisk.severity === "critical" || bpRisk.severity === "high" ? "#dc2626" : "#0f172a" }}>
                {vitals?.bpSystolic && vitals?.bpDiastolic ? `${vitals.bpSystolic}/${vitals.bpDiastolic} mmHg` : "غير مسجل"}
              </div>
              <div style={{ fontSize: "7.5pt", fontWeight: 700, color: bpRisk.severity === "critical" ? "#dc2626" : bpRisk.severity === "medium" ? "#d97706" : "#059669" }}>
                {bpRisk.label}
              </div>
            </div>

            <div style={{ borderRight: "1px solid #e2e8f0", paddingRight: "2mm" }}>
              <div style={{ fontSize: "8pt", color: "#64748b" }}>النبض (Pulse)</div>
              <div style={{ fontWeight: 800, fontSize: "11pt", color: "#0f172a" }}>
                {vitals?.pulse ? `${vitals.pulse} bpm` : "—"}
              </div>
              <div style={{ fontSize: "7.5pt", color: "#64748b" }}>معدل ضربات القلب</div>
            </div>

            <div style={{ borderRight: "1px solid #e2e8f0", paddingRight: "2mm" }}>
              <div style={{ fontSize: "8pt", color: "#64748b" }}>السكر العشوائي (RBS)</div>
              <div style={{ fontWeight: 800, fontSize: "11pt", color: vitals?.bloodSugar && vitals.bloodSugar >= 200 ? "#dc2626" : "#0f172a" }}>
                {vitals?.bloodSugar ? `${vitals.bloodSugar} mg/dL` : "—"}
              </div>
              <div style={{ fontSize: "7.5pt", color: "#64748b" }}>
                {vitals?.bloodSugar ? (vitals.bloodSugar >= 200 ? "مرتفع" : "طبيعي") : "غير مسجل"}
              </div>
            </div>

            <div>
              <div style={{ fontSize: "8pt", color: "#64748b" }}>فصيلة الدم (Blood Group)</div>
              <div style={{ fontWeight: 900, fontSize: "13pt", color: "#b91c1c" }}>
                {vitals?.bloodGroup || "—"}
              </div>
              <div style={{ fontSize: "7.5pt", color: "#64748b" }}>
                {vitals?.recordedAt ? `تاريخ: ${vitals.recordedAt}` : "—"}
              </div>
            </div>
          </div>
        </div>

        {/* 3. التنبيهات الطبية والسوابق المرضية والحساسية */}
        <div style={{ margin: "3mm 0", border: "1px solid #fca5a5", background: "#fff1f2", borderRadius: "2mm", padding: "2.5mm 3mm" }}>
          <div style={{ display: "flex", alignItems: "center", gap: "2mm", marginBottom: "1.5mm" }}>
            <span style={{ fontSize: "12pt" }}>⚠️</span>
            <span style={{ fontWeight: 800, fontSize: "9.5pt", color: "#9f1239" }}>
              السوابق المرضية والتنبيهات السريرية (Medical Alerts & Allergies):
            </span>
          </div>
          {badges.length > 0 ? (
            <div style={{ display: "flex", flexWrap: "wrap", gap: "2mm", marginBottom: "1.5mm" }}>
              {badges.map((b) => (
                <span
                  key={b.id}
                  style={{
                    background: "#fee2e2",
                    color: "#991b1b",
                    border: "1px solid #f87171",
                    borderRadius: "1.5mm",
                    padding: "0.5mm 2.5mm",
                    fontSize: "8.5pt",
                    fontWeight: 700,
                  }}
                >
                  {b.icon} {b.label}
                </span>
              ))}
            </div>
          ) : (
            <p style={{ margin: 0, fontSize: "8.5pt", color: "#475569" }}>
              لا توجد حساسية أو أمراض مزمنة شائعة مسجلة في ملف المريض.
            </p>
          )}
          {customNote && (
            <p style={{ margin: "1.5mm 0 0", fontSize: "8.5pt", color: "#881337", fontWeight: 600 }}>
              ملاحظة الطبيب: {customNote}
            </p>
          )}
        </div>

        {/* 4. ملخص تشخيص ومخطط الأسنان */}
        <div style={{ margin: "3mm 0" }}>
          <h3 style={{ fontSize: "10pt", fontWeight: 800, margin: "0 0 1.5mm", color: "#0f172a" }}>
            🦷 ملخص المخطط الحالي وسجل حالات الأسنان
          </h3>
          {chartData ? <div style={{ display: "flex", gap: "2mm", marginBottom: "2mm", fontSize: "8.5pt" }}>
            <span style={{ background: "#f1f5f9", padding: "1mm 2.5mm", borderRadius: "1.5mm" }}>
              الأسنان الموثقة: <strong>{chartSummary.charted}</strong>
            </span>
            <span style={{ background: "#fee2e2", color: "#991b1b", padding: "1mm 2.5mm", borderRadius: "1.5mm" }}>
              تسوّس نشط: <strong>{chartSummary.caries}</strong>
            </span>
            <span style={{ background: "#fef3c7", color: "#92400e", padding: "1mm 2.5mm", borderRadius: "1.5mm" }}>
              خطة علاج مقترحة: <strong>{chartSummary.planned}</strong>
            </span>
            <span style={{ background: "#dcfce7", color: "#166534", padding: "1mm 2.5mm", borderRadius: "1.5mm" }}>
              إجراءات منجزة: <strong>{chartSummary.completed}</strong>
            </span>
            <span style={{ background: "#e2e8f0", color: "#475569", padding: "1mm 2.5mm", borderRadius: "1.5mm" }}>
              مفقود/مخلوع: <strong>{chartSummary.absent}</strong>
            </span>
          </div> : <p role="alert" style={{ fontSize: "8.5pt", color: "#9f1239" }}>
            تعذّر تحميل مخطط الأسنان؛ هذا القسم غير مكتمل. أعد تحميل الملف قبل طباعته.
          </p>}

          {!chartData ? null : chartRecords.length > 0 ? (
            <PrintTableFrame><table style={{ width: "100%", fontSize: "8pt", borderCollapse: "collapse", textAlign: "right" }}>
              <thead>
                <tr style={{ background: "#f8fafc", borderBottom: "1px solid #cbd5e1" }}>
                  <th style={{ padding: "1.5mm" }}>رقم السن (FDI / Univ)</th>
                  <th style={{ padding: "1.5mm" }}>الاسم التشريحي</th>
                  <th style={{ padding: "1.5mm" }}>الحالة السريرية</th>
                  <th style={{ padding: "1.5mm" }}>المرحلة</th>
                  <th style={{ padding: "1.5mm" }}>الأسطح</th>
                  <th style={{ padding: "1.5mm" }}>التسجيل والملاحظات</th>
                </tr>
              </thead>
              <tbody>
                {chartRecords.map((r) => (
                  <tr key={r.id} style={{ borderBottom: "1px solid #f1f5f9" }}>
                    <td style={{ padding: "1.5mm", fontWeight: 700 }} className="num">
                      {r.toothCode} (#{toUniversal(r.toothCode)})
                    </td>
                    <td style={{ padding: "1.5mm" }}>{toothName(r.toothCode)}</td>
                    <td style={{ padding: "1.5mm", fontWeight: 700 }}>{CONDITION_LABEL[r.condition]}</td>
                    <td style={{ padding: "1.5mm" }}>{STAGE_LABEL[r.stage]}</td>
                    <td style={{ padding: "1.5mm" }} className="num">{r.surfaces || "—"}</td>
                    <td style={{ padding: "1.5mm", color: "#64748b" }}>
                      <div style={{ fontSize: "7.5pt" }}>
                        {r.recordedAt ? `سُجل: ${friendlyDateLong(clinicDateString(new Date(r.recordedAt), CLINIC_ZONE_FALLBACK))}` : ""}
                        {r.visitId ? ` · زيارة #${r.visitId}` : ""}
                      </div>
                      <div>{r.note || "—"}</div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table></PrintTableFrame>
          ) : (
            <p style={{ margin: "2mm 0", fontSize: "8.5pt", color: "#64748b" }}>لا توجد إجراءات مسجلة على المخطط السني بعد.</p>
          )}
        </div>

        {/* 5. سجل الزيارات والمعالجات السريرية */}
        <div style={{ margin: "3mm 0" }}>
          <h3 style={{ fontSize: "10pt", fontWeight: 800, margin: "0 0 1.5mm", color: "#0f172a" }}>
            📋 أحدث الزيارات السريرية المسجّلة ({visits.length} زيارة)
          </h3>
          <p style={{ fontSize: "8pt", color: "#64748b" }}>يعرض هذا القسم أحدث 50 زيارة كحد أقصى؛ لا يمثل كامل التاريخ إذا تجاوز الملف هذا العدد.</p>
          {visits.length > 0 ? (
            <PrintTableFrame><table style={{ width: "100%", fontSize: "8pt", borderCollapse: "collapse", textAlign: "right" }}>
              <thead>
                <tr style={{ background: "#f8fafc", borderBottom: "1px solid #cbd5e1" }}>
                  <th style={{ padding: "1.5mm" }}>التاريخ</th>
                  <th style={{ padding: "1.5mm" }}>الكرسي / العيادة</th>
                  <th style={{ padding: "1.5mm" }}>الحالة</th>
                  <th style={{ padding: "1.5mm" }}>ملاحظة الزيارة</th>
                </tr>
              </thead>
              <tbody>
                {visits.map((v) => (
                  <tr key={v.id} style={{ borderBottom: "1px solid #f1f5f9" }}>
                    <td style={{ padding: "1.5mm" }}>{friendlyDateLong(clinicDateString(new Date(v.arrivedAt), CLINIC_ZONE_FALLBACK))}</td>
                    <td style={{ padding: "1.5mm", fontWeight: 600 }}>{v.chair ? `الكرسي #${v.chair}` : "العيادة العامة"}</td>
                    <td style={{ padding: "1.5mm" }}>
                      {v.status === "done" ? "مكتملة ✓" : v.status === "in_chair" ? "على الكرسي" : "في الانتظار"}
                    </td>
                    <td style={{ padding: "1.5mm", color: "#64748b" }}>{v.note || "لا توجد ملاحظة مسجّلة"}</td>
                  </tr>
                ))}
              </tbody>
            </table></PrintTableFrame>
          ) : (
            <p style={{ margin: "2mm 0", fontSize: "8.5pt", color: "#64748b" }}>لا توجد زيارات سابقة موثقة.</p>
          )}
        </div>

        <PatientDossierEndo patientId={id} treatments={endoTreatments} />

        {/* 6. الموقف المالي للمريض */}
        {showFinance && !balances ? <p role="alert" style={{ margin: "3mm 0", fontSize: "8.5pt", color: "#9f1239" }}>
          تعذّر تحميل الملخص المالي؛ هذا القسم غير مكتمل. أعد تحميل الملف قبل طباعته.
        </p> : null}
        {showFinance && balances && (() => {
          const currencies = activeBalanceCurrencies(balances, CLINIC_BASE_CURRENCY);
          return (
            <div style={{ margin: "3mm 0", padding: "2mm 3mm", background: "#f8fafc", borderRadius: "2mm", border: "1px solid #e2e8f0", fontSize: "8.5pt" }}>
              {currencies.map((currency) => {
                const bucket = balances[currency];
                const billed = bucket.billedMinor;
                return (
                  <div key={currency} style={{ display: "flex", flexWrap: "wrap", gap: "2mm", justifyContent: "space-between", alignItems: "center" }}>
                    {currencies.length > 1 ? <strong>{CURRENCY_LABEL[currency]}</strong> : null}
                    <span>
                      إجمالي الفواتير: <strong>{formatMoney(billed, currency)}</strong>
                    </span>
                    <span>
                      الرصيد السابق: <strong>{formatMoney(bucket.openingMinor, currency)}</strong>
                    </span>
                    <span>
                      إجمالي المسدد: <strong>{formatMoney(bucket.collectedMinor, currency)}</strong>
                    </span>
                    <span style={{ fontWeight: 800, color: bucket.dueMinor > 0 ? "#b91c1c" : "#059669" }}>
                      الرصيد المتبقي (الذمة): {formatMoney(bucket.dueMinor, currency)}
                    </span>
                  </div>
                );
              })}
            </div>
          );
        })()}

        <div className="rule" style={{ margin: "4mm 0 2mm" }} />

        {/* 7. التوقيع والاعتماد السريري */}
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "6mm", margin: "4mm 0", fontSize: "9pt", textAlign: "center" }}>
          <div>
            <div style={{ fontWeight: 700, marginBottom: "12mm" }}>توقيع وخاتم الطبيب المعالج:</div>
            <div style={{ borderBottom: "1px dashed #94a3b8", width: "60%", margin: "0 auto" }}></div>
          </div>
          <div>
            <div style={{ fontWeight: 700, marginBottom: "12mm" }}>اعتماد الإدارة الطبية / الختم الرسمي:</div>
            <div style={{ borderBottom: "1px dashed #94a3b8", width: "60%", margin: "0 auto" }}></div>
          </div>
        </div>

        <div style={{ textAlign: "center", fontSize: "7.5pt", color: "#94a3b8", marginTop: "2mm" }}>
          ملخص سريري مطبوع من نظام إدارة مركز الأسنان · <span dir="ltr">Clinical summary</span> · {friendlyDateLong(today)}
        </div>
          </td></tr></tbody>
        </table>
      </div>
    </>
  );
}
