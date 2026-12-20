import { NextResponse } from "next/server";
import { JSON_BODY_LIMIT_BYTES } from "@/lib/security-limits";
import { bodyErrorResponse, readJsonBody } from "@/lib/http-body";
import { clinicDateString } from "@/lib/schedule";
import { type RadiologyRequest } from "@/lib/radiology-requests";
import { CLINIC_TIME_ZONE, findUserByUsername } from "@/lib/db";
import { canAccessPatient } from "@/lib/patient-access";
import { clinicalCapabilityOf } from "@/lib/clinical-identity";
import { requireSession } from "@/lib/session";
import { selectRequestStaffEnvelope } from "@/lib/staff-session-admission";
import { issueRadiologyRequest, listRadiologyRequests, radiologyDraft } from "@/lib/radiology-requests";

export const dynamic = "force-dynamic";
type Params = { params: Promise<{ id: string }> };
const reply = (body: unknown, status = 200) =>
  NextResponse.json(body, { status, headers: { "Cache-Control": "private, no-store" } });

const present = (row: RadiologyRequest) => ({ ...row, date: clinicDateString(new Date(row.createdAt), CLINIC_TIME_ZONE) });

async function access({ params }: Params) {
  if ((await selectRequestStaffEnvelope()).kind !== "legacy") return null;
  const session = await requireSession();
  const id = (await params).id;
  if (!session || !["admin", "doctor"].includes(session.role) || !/^[1-9]\d*$/.test(id) ||
      !Number.isSafeInteger(Number(id)) || !await canAccessPatient(session, Number(id)).catch(() => false)) return null;
  const user = await findUserByUsername(session.username).catch(() => null);
  if (!user?.isActive) return null;
  const capability = clinicalCapabilityOf({ role: session.role, doctorPartyId: user.partyId });
  return { session, patientId: Number(id), doctorId: capability.ok ? capability.partyId : null };
}

export async function GET(_: Request, params: Params) {
  const scope = await access(params);
  if (!scope) return reply({ message: "الطلبات غير متاحة." }, 403);
  try {
    return reply({ canIssue: !!scope.doctorId, requestScope: scope.doctorId ? scope.session.userId : null, orders: (await listRadiologyRequests(scope.patientId)).map(present) });
  } catch { return reply({ message: "تعذّر تحميل طلبات الأشعة." }, 500); }
}

export async function POST(request: Request, params: Params) {
  const scope = await access(params);
  if (!scope?.doctorId) return reply({ message: "يلزم حساب مرتبط بطبيب لإصدار الطلب." }, 403);
  let body: unknown;
  try { body = await readJsonBody(request, JSON_BODY_LIMIT_BYTES); }
  catch (error) { return bodyErrorResponse(error) ?? reply({ message: "طلب غير صالح." }, 400); }
  const draft = radiologyDraft(body);
  if (!draft) return reply({ message: "تحقق من اسم المركز والفحص المطلوب." }, 400);
  try {
    const order = await issueRadiologyRequest(scope.patientId, scope.doctorId, scope.session.username, scope.session.role, draft);
    return order ? reply(present(order), 201) : reply({ message: "تعذّر الإصدار. راجع السجل وهوية الطبيب." }, 409);
  } catch { return reply({ message: "تعذّر حفظ الطلب. أعد المحاولة." }, 500); }
}
