import { getCephStudy } from "@/lib/db";
import { orthoAnalysisHref } from "@/lib/patient-navigation";
import { requireSession } from "@/lib/session";
import { getAccessibleCephPatientId } from "@/lib/ceph-page-access";
import { notFound, redirect } from "next/navigation";

export const dynamic = "force-dynamic";

/** Resolve historical bookmarks only after checking the study's patient and X-ray access. */
export default async function CephWorkspacePage({ params }: { params: Promise<{ id: string }> }) {
  const session = await requireSession();
  if (!session) redirect("/login");

  const { id: raw } = await params;
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id <= 0) {
    return <p className="p-6 text-sm text-red-700">رقم التحليل غير صالح.</p>;
  }

  const patientId = await getAccessibleCephPatientId(session, id);
  if (patientId === null) notFound();

  const study = await getCephStudy(id);
  if (!study || study.analysis.patientId !== patientId) {
    return <p className="p-6 text-sm text-red-700">التحليل غير موجود أو مرفوض.</p>;
  }
  redirect(orthoAnalysisHref(patientId, study.analysis.orthoCaseId));
}
