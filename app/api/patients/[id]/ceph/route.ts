import { NextResponse } from "next/server";
import { JSON_BODY_LIMIT_BYTES } from "@/lib/security-limits";
import { bodyErrorResponse, readJsonBody } from "@/lib/http-body";
import {
  createCephAnalysis, listPatientCephAnalyses,
  type CephPhase,
} from "@/lib/db";
import { requireSession } from "@/lib/session";
import { canAccessPatient } from "@/lib/patient-access";
import { resolveSessionOrthoPermissions } from "@/lib/ortho-privacy-db";
import { selectRequestStaffEnvelope } from "@/lib/staff-session-admission";
import { NO_STORE, canonicalPatientReadFailure } from "@/lib/canonical-patient-http";
import { canonicalCephCreateQuery, readCanonicalCephCreateContext } from "@/lib/canonical-ceph-create-context";
import { canonicalCephReadId, readCanonicalCephList, CanonicalCephReadRefusal } from "@/lib/canonical-ceph-reads";
import { CanonicalCephCreateRefusal, commandCanonicalCephCreate } from "@/lib/canonical-ceph-create-command";


export const dynamic = "force-dynamic";

/**
 * تحليلات السيفالومتري لمريض.
 *
 * القراءة لأي من يدخل البرنامج — القياسات تُقرأ ولا تُخفى عن من يعالج. والفتح
 * أيضًا مفتوح، لأن فتح مسودة ليس قرارًا سريريًا: الاعتماد هو القرار، وهو محروس
 * في مساره بشروطه (معايرة + معالم كاملة + توقيع).
 */

const denied = () =>
  NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401 });

const patientIdFrom = async (context: { params: Promise<{ id: string }> }) => {
  const { id } = await context.params;
  const value = Number(id);
  return Number.isInteger(value) && value > 0 ? value : null;
};

export async function GET(_request: Request, context: { params: Promise<{ id: string }> }) {
  const selected=await selectRequestStaffEnvelope();
  if(selected.kind==="denied")return NextResponse.json({message:"انتهت الجلسة. سجّل الدخول من جديد."},{status:401,headers:NO_STORE});
  if(selected.kind==="canonical") {
    try {
      const params = new URL(_request.url).searchParams;
      if (params.has("create")) {
        const input = canonicalCephCreateQuery((await context.params).id, params);
        return NextResponse.json(await readCanonicalCephCreateContext(selected.handle, input.patientId, input.imagesBefore), { headers: NO_STORE });
      }
      const patientId=canonicalCephReadId((await context.params).id,new URL(_request.url).searchParams,true);
      return NextResponse.json(await readCanonicalCephList(selected.handle,patientId),{headers:NO_STORE});
    } catch(error) {
      if(error instanceof CanonicalCephReadRefusal)return NextResponse.json({code:error.code,message:error.message},{status:409,headers:NO_STORE});
      return canonicalPatientReadFailure(error,"تعذّر قراءة دراسات السيفالومتري؛ لم يُعتبر السجل فارغًا.");
    }
  }

  const session = await requireSession();
  if (!session) return denied();
  const patientId = await patientIdFrom(context);
  if (!patientId) return NextResponse.json({ message: "رقم الملف غير صالح." }, { status: 400 });
  if (!(await canAccessPatient(session, patientId, "canViewXrays"))) {
    return NextResponse.json({ message: "غير مصرّح لك بالوصول لتحليلات هذا المريض." }, { status: 403 });
  }
  const orthoPerms = await resolveSessionOrthoPermissions(session, {
    patientId: String(patientId),
    section: "measurements",
    tab: "ceph",
    field: "measurements_ceph",
    operation: "read",
  });
  if (
    !orthoPerms.isOwner &&
    (!orthoPerms.permissions["ortho.module.access"] || !orthoPerms.fieldMatrix.measurements_ceph.canRead)
  ) {
    return NextResponse.json({ message: "لا تملك صلاحية عرض القياسات السيفالومترية لهذا المريض." }, { status: 403 });
  }

  try {
    const analyses = await listPatientCephAnalyses(patientId);
    return NextResponse.json({ analyses });
  } catch {
    return NextResponse.json({ message: "تعذّر تحميل تحليلات السيفالو." }, { status: 500 });
  }
}

const PHASES: CephPhase[] = ["pretreatment", "during", "posttreatment", "followup"];

const dateOrNull = (v: unknown): string | null => {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return null;
  const d = new Date(`${v}T00:00:00Z`);
  return Number.isNaN(d.getTime()) ? null : v;
};

const textOrNull = (v: unknown, cap: number): string | null => {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t ? t.slice(0, cap) : null;
};

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  if (selected.kind === "canonical") {
    try {
      const body: unknown = await readJsonBody(request, JSON_BODY_LIMIT_BYTES);
      if ([...new URL(request.url).searchParams.keys()].length) throw new CanonicalCephCreateRefusal("invalid_ceph_create", 400, "فتح المسودة لا يقبل مرشحات إضافية.");
      return NextResponse.json(await commandCanonicalCephCreate(selected.handle, (await context.params).id, body), { status: 201, headers: NO_STORE });
    } catch (error) {
      const bounded = bodyErrorResponse(error);
      if (bounded) { bounded.headers.set("Cache-Control", "private, no-store"); return bounded; }
      if (error instanceof CanonicalCephCreateRefusal) return NextResponse.json({ code: error.code, message: error.message }, { status: error.status, headers: NO_STORE });
      return canonicalPatientReadFailure(error, "تعذّر تأكيد فتح المسودة. راجع الدراسات قبل أي طلب جديد.");
    }
  }

  const session = await requireSession();
  if (!session) return denied();
  const patientId = await patientIdFrom(context);
  if (!patientId) return NextResponse.json({ message: "رقم الملف غير صالح." }, { status: 400 });
  if (!(await canAccessPatient(session, patientId, "canUploadXrays"))) {
    return NextResponse.json({ message: "غير مصرّح لك بفتح تحليل سيفالو لهذا المريض." }, { status: 403 });
  }
  const orthoPerms = await resolveSessionOrthoPermissions(session, {
    patientId: String(patientId),
    section: "measurements",
    tab: "ceph",
    field: "measurements_ceph",
    operation: "create",
  });
  if (
    !orthoPerms.isOwner &&
    (!orthoPerms.permissions["ortho.module.access"] || !orthoPerms.permissions["ortho.measurement.perform"])
  ) {
    return NextResponse.json({ message: "لا تملك صلاحية إجراء القياسات السيفالومترية." }, { status: 403 });
  }

  let body: unknown;
  try { body = await readJsonBody(request, JSON_BODY_LIMIT_BYTES); } catch (error) { const bounded = bodyErrorResponse(error); if (bounded) return bounded;
    return NextResponse.json({ message: "طلب غير صالح." }, { status: 400 });
  }
  const source = (body ?? {}) as Record<string, unknown>;
  const documentId = Number(source.documentId);
  if (!Number.isInteger(documentId) || documentId <= 0) {
    return NextResponse.json({ message: "اختر الشععة التي سيُرسم عليها." }, { status: 400 });
  }

  const phase = PHASES.includes(source.phase as CephPhase) ? (source.phase as CephPhase) : "pretreatment";
  const orthoCaseId = Number.isInteger(source.orthoCaseId) && Number(source.orthoCaseId) > 0
    ? Number(source.orthoCaseId) : null;

  // تحذير التكرار (لا منع): نفس الشععة قد تُعاد لسبب مشروع — كتحليلٍ آخر أو
  // تصحيحٍ بعد رفض، لكن الطبيب يُنذَر قبل أن يفتح.
  const existing = await listPatientCephAnalyses(patientId);
  const sameDoc = existing.filter((a) => a.documentId === documentId);
  const duplicateWarning = sameDoc.length > 0
    ? `للهذه الشععة ${sameDoc.length} دراسة سابقة (${sameDoc.map((a) => `#${a.id}`).join("، ")}) — تابع إن كان ذلك مقصودًا.`
    : null;

  try {
    const created = await createCephAnalysis({
      patientId, documentId, createdBy: session.username,
      orthoCaseId,
      phase,
      xrayDate: dateOrNull(source.xrayDate),
      device: textOrNull(source.device, 120),
      refSet: textOrNull(source.refSet, 60),
    });
    if (!created.ok) return NextResponse.json({ message: created.message }, { status: 409 });
    return NextResponse.json({ id: created.id, duplicateWarning }, { status: 201 });
  } catch {
    return NextResponse.json({ message: "تعذّر فتح التحليل. تأكد من المستند." }, { status: 500 });
  }
}
