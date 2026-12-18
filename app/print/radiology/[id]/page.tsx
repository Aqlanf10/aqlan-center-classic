import { notFound } from "next/navigation";
import { PrintMetadata } from "@/components/PrintDocument";
import { PrintHeader, PrintFooter } from "@/components/PrintHeader";
import { PrintButton, ReprintMark } from "@/components/PrintButton";
import { getRadiologyRequest } from "@/lib/radiology-requests";
import { CLINIC_TIME_ZONE, getPatient, getSettingsSafe } from "@/lib/db";
import { canAccessPatient } from "@/lib/patient-access";
import { requireSession } from "@/lib/session";
import { selectRequestStaffEnvelope } from "@/lib/staff-session-admission";
import { clinicDateString } from "@/lib/schedule";
import { friendlyDateLong } from "@/lib/reminders";

export const dynamic = "force-dynamic";

export default async function RadiologyPrintPage({ params }: { params: Promise<{ id: string }> }) {
  if ((await selectRequestStaffEnvelope()).kind !== "legacy") notFound();
  const session = await requireSession();
  const { id } = await params;
  if (!session || !["doctor", "admin"].includes(session.role) || !/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) notFound();
  const order = await getRadiologyRequest(Number(id));
  if (!order || !await canAccessPatient(session, order.patientId).catch(() => false)) notFound();
  const [patient, settings] = await Promise.all([getPatient(order.patientId), getSettingsSafe()]);
  if (!patient) notFound();
  const date = clinicDateString(new Date(order.createdAt), CLINIC_TIME_ZONE);
  return (
    <>
      <PrintButton docType="radiology" docId={order.id} />
      <div className="sheet sheet-a5">
        <ReprintMark />
        <PrintHeader settings={settings} title="طلب أشعة" compact />
        <PrintMetadata>
          <div className="line"><span>تاريخ الإصدار</span><span>{friendlyDateLong(date)}</span></div>
          <div className="line"><span>رقم الطلب</span><bdi>{order.id}</bdi></div>
        </PrintMetadata>
        <div className="rule" />
        <div className="line"><span>المريض</span><bdi>{patient.fullName}</bdi></div>
        <div className="line"><span>رقم الملف</span><bdi>{patient.patientNumber}</bdi></div>
        <div className="line"><span>مركز الأشعة</span><bdi style={{ overflowWrap: "anywhere" }}>{order.center}</bdi></div>
        <h2 style={{ marginTop: "6mm" }}>الفحص المطلوب</h2>
        <p style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{order.study}</p>
        <div className="sign-row"><span>الطبيب المعالج</span><bdi>{order.doctorName}</bdi></div>
        <PrintFooter settings={settings} />
      </div>
    </>
  );
}
