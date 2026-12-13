import { NextResponse } from "next/server";
import { getPool } from "@/lib/db";
import { JSON_BODY_LIMIT_BYTES } from "@/lib/security-limits";
import { bodyErrorResponse, readJsonBody } from "@/lib/http-body";
import { requireSession, revalidateSessionInTransaction } from "@/lib/session";
import { canAccessPatient } from "@/lib/patient-access";
import { hasLiveCapability, resolveLiveStaffAccess } from "@/lib/staff-access-server";
import { selectRequestStaffEnvelope } from "@/lib/staff-session-admission";
import { NO_STORE, canonicalPatientReadFailure } from "@/lib/canonical-patient-http";
import {
  commandCanonicalLabOperation,
  dispatchLabOperationOn,
  parsePositiveLabId,
  readCanonicalLabOperations,
} from "@/lib/canonical-lab-operations";
import {
  LabOperationsCustodyError,
  getLabOrderCustodyDetailOn,
  readLabOperationsDashboardOn,
  type LabCustodyActor,
} from "@/lib/lab-operations-custody";
import { LabFinancialBoundaryError } from "@/lib/lab-financial-boundary";

export const dynamic = "force-dynamic";

const ALLOWED_LEGACY_ROLES = new Set(["admin", "reception", "doctor"]);

function handleDomainError(error: unknown) {
  if (error instanceof LabOperationsCustodyError) {
    return NextResponse.json({ code: error.code, message: error.message }, { status: error.status, headers: NO_STORE });
  }
  if (error instanceof LabFinancialBoundaryError) {
    return NextResponse.json({ code: error.code, message: error.message }, { status: 409, headers: NO_STORE });
  }
  if (error instanceof Error && error.message === "STAFF_OPERATION_RECORD_SCOPE_DENIED") {
    return NextResponse.json({ message: "صلاحيات هذا الحساب لا تشمل متابعة أعمال المعمل." }, { status: 403, headers: NO_STORE });
  }
  const canonicalFailure = canonicalPatientReadFailure(error, "تعذّر تنفيذ عملية المعمل.");
  if (canonicalFailure) return canonicalFailure;
  console.error("Lab operations route failure:", error);
  return NextResponse.json({ message: "تعذّر تنفيذ عملية المعمل." }, { status: 500, headers: NO_STORE });
}

export async function GET(request: Request) {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  }
  const url = new URL(request.url);
  const rawOrderId = url.searchParams.get("orderId");
  const orderId = rawOrderId !== null && rawOrderId !== "" ? parsePositiveLabId(rawOrderId) : null;
  if (rawOrderId !== null && rawOrderId !== "" && orderId === null) {
    return NextResponse.json({ message: "رقم أمر المعمل غير صالح." }, { status: 400, headers: NO_STORE });
  }

  if (selected.kind === "canonical") {
    try {
      return NextResponse.json(await readCanonicalLabOperations(selected.handle, orderId), { headers: NO_STORE });
    } catch (error) {
      return handleDomainError(error);
    }
  }

  const session = await requireSession();
  if (!session) return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  if (!ALLOWED_LEGACY_ROLES.has(session.role)) {
    return NextResponse.json({ message: "غير مصرّح لك بمتابعة عمليات المعمل." }, { status: 403, headers: NO_STORE });
  }
  const pool = getPool();
  const access = await resolveLiveStaffAccess(session);
  if (!access || !access.effective["lab.orders.view"]) {
    return NextResponse.json({ message: "صلاحيات هذا الحساب لا تشمل متابعة طلبات المعمل." }, { status: 403, headers: NO_STORE });
  }
  const scopeDoctor = access.patientScope === "own" ? access.clinicianPartyId : null;
  if (access.patientScope === "none") {
    return NextResponse.json({ message: "صلاحيات هذا الحساب لا تشمل ملفات المرضى." }, { status: 403, headers: NO_STORE });
  }

  try {
    if (orderId !== null) {
      const detail = await getLabOrderCustodyDetailOn(pool, orderId);
      if (!detail || (scopeDoctor !== null && !(await canAccessPatient(session, detail.patientId)))) {
        return NextResponse.json({ message: "أمر المعمل غير موجود." }, { status: 404, headers: NO_STORE });
      }
      return NextResponse.json({ detail }, { headers: NO_STORE });
    }
    const dashboard = await readLabOperationsDashboardOn(pool, scopeDoctor);
    return NextResponse.json(dashboard, { headers: NO_STORE });
  } catch (error) {
    return handleDomainError(error);
  }
}

export async function POST(request: Request) {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  }

  let parsedBody: unknown;
  try {
    parsedBody = await readJsonBody(request, JSON_BODY_LIMIT_BYTES);
  } catch (error) {
    return bodyErrorResponse(error) ?? NextResponse.json({ message: "بيانات غير صالحة." }, { status: 400, headers: NO_STORE });
  }
  if (!parsedBody || typeof parsedBody !== "object" || Array.isArray(parsedBody)) {
    return NextResponse.json({ message: "بيانات غير صالحة." }, { status: 400, headers: NO_STORE });
  }
  const source = parsedBody as Record<string, unknown>;

  if (selected.kind === "canonical") {
    try {
      return NextResponse.json(await commandCanonicalLabOperation(selected.handle, source), { headers: NO_STORE });
    } catch (error) {
      return handleDomainError(error);
    }
  }

  const session = await requireSession();
  if (!session) return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  if (!ALLOWED_LEGACY_ROLES.has(session.role)) {
    return NextResponse.json({ message: "لا تملك صلاحية تنفيذ عمليات المعمل." }, { status: 403, headers: NO_STORE });
  }
  if (!(await hasLiveCapability(session, "lab.orders.edit"))) {
    return NextResponse.json({ message: "صلاحيات هذا الحساب لا تسمح بتعديل أو متابعة أوامر المعمل." }, { status: 403, headers: NO_STORE });
  }

  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const active = await revalidateSessionInTransaction(session, client);
    if (!active || !ALLOWED_LEGACY_ROLES.has(active.role)) {
      await client.query("ROLLBACK");
      return NextResponse.json({ message: "انتهت الجلسة أو لا تملك الصلاحية." }, { status: 403, headers: NO_STORE });
    }
    const { rows: [userRow] } = await client.query<{ id: number; display_name: string | null }>(
      `SELECT id, display_name FROM users WHERE username = $1 AND is_active = TRUE`,
      [active.username],
    );
    if (!userRow) {
      await client.query("ROLLBACK");
      return NextResponse.json({ message: "تعذّر مطابقة حساب المستخدم." }, { status: 401, headers: NO_STORE });
    }
    const actor: LabCustodyActor = {
      userId: userRow.id,
      username: active.username,
      displayName: userRow.display_name ?? active.username,
      role: active.role,
      isOwner: active.role === "admin",
      mayCloseClinical: active.role === "admin" || active.role === "doctor",
      mayBookAppointment: true,
      mayResolveOwnerExceptions: active.role === "admin",
      canAccessPatient: async (patientId) => canAccessPatient(active, patientId, undefined, client, "nowait"),
    };
    const result = await dispatchLabOperationOn(client, source, actor);
    await client.query("COMMIT");
    return NextResponse.json(result, { headers: NO_STORE });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    return handleDomainError(error);
  } finally {
    client.release();
  }
}
