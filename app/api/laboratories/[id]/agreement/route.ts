import { NextResponse } from "next/server";
import { getPool } from "@/lib/db";
import { JSON_BODY_LIMIT_BYTES } from "@/lib/security-limits";
import { bodyErrorResponse, readJsonBody } from "@/lib/http-body";
import { requireSession, revalidateSessionInTransaction } from "@/lib/session";
import { isAdmin } from "@/lib/roles";
import { hasLiveCapability } from "@/lib/staff-access-server";
import { selectRequestStaffEnvelope } from "@/lib/staff-session-admission";
import { NO_STORE, canonicalPatientReadFailure } from "@/lib/canonical-patient-http";
import {
  commandCanonicalLabAgreement,
  parsePositiveLabId,
  readCanonicalLabAgreement,
} from "@/lib/canonical-lab-operations";
import {
  LabOperationsCustodyError,
  getLabAgreementOn,
  upsertLabAgreementOn,
} from "@/lib/lab-operations-custody";
import type { LabAgreementCadence, LabAgreementRemakePolicy } from "@/lib/lab-operations-custody-types";

export const dynamic = "force-dynamic";

export async function GET(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const partyId = parsePositiveLabId(id);
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  }
  if (!partyId) {
    return NextResponse.json({ message: "رقم المختبر غير صالح." }, { status: 400, headers: NO_STORE });
  }

  if (selected.kind === "canonical") {
    try {
      return NextResponse.json(await readCanonicalLabAgreement(selected.handle, partyId), { headers: NO_STORE });
    } catch (error) {
      if (error instanceof LabOperationsCustodyError) {
        return NextResponse.json({ message: error.message }, { status: error.status, headers: NO_STORE });
      }
      const fail = canonicalPatientReadFailure(error, "تعذّر قراءة اتفاقية المختبر.");
      if (fail) return fail;
      return NextResponse.json({ message: "تعذّر قراءة اتفاقية المختبر." }, { status: 500, headers: NO_STORE });
    }
  }

  const session = await requireSession();
  if (!session) return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  if (!["admin", "reception", "doctor"].includes(session.role) || !(await hasLiveCapability(session, "lab.orders.view"))) {
    return NextResponse.json({ message: "غير مصرّح بعرض اتفاقية المختبر." }, { status: 403, headers: NO_STORE });
  }
  const includeCurrency = session.role === "admin" || await hasLiveCapability(session, "lab.pricing.view");
  const agreement = await getLabAgreementOn(getPool(), partyId, { includeCurrency });
  if (!agreement) return NextResponse.json({ message: "المختبر غير موجود." }, { status: 404, headers: NO_STORE });
  return NextResponse.json({ agreement }, { headers: NO_STORE });
}

export async function PUT(request: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const partyId = parsePositiveLabId(id);
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  }
  if (!partyId) {
    return NextResponse.json({ message: "رقم المختبر غير صالح." }, { status: 400, headers: NO_STORE });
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
  const body = parsedBody as Record<string, unknown>;
  const input = {
    workTurnaroundDays: typeof body.workTurnaroundDays === "number" ? body.workTurnaroundDays : undefined,
    tryInTurnaroundDays: typeof body.tryInTurnaroundDays === "number" ? body.tryInTurnaroundDays : undefined,
    adjustmentTurnaroundDays: typeof body.adjustmentTurnaroundDays === "number" ? body.adjustmentTurnaroundDays : undefined,
    glazeTurnaroundDays: typeof body.glazeTurnaroundDays === "number" ? body.glazeTurnaroundDays : undefined,
    remakePolicy: typeof body.remakePolicy === "string" ? (body.remakePolicy as LabAgreementRemakePolicy) : undefined,
    remakeWarrantyDays: typeof body.remakeWarrantyDays === "number" ? body.remakeWarrantyDays : undefined,
    statementCadence: typeof body.statementCadence === "string" ? (body.statementCadence as LabAgreementCadence) : undefined,
    statementDay: typeof body.statementDay === "number" ? body.statementDay : undefined,
    currency: typeof body.currency === "string" ? (body.currency as "YER" | "SAR" | "USD") : undefined,
    notes: typeof body.notes === "string" ? body.notes : null,
  };

  if (selected.kind === "canonical") {
    try {
      return NextResponse.json(await commandCanonicalLabAgreement(selected.handle, partyId, input), { headers: NO_STORE });
    } catch (error) {
      if (error instanceof LabOperationsCustodyError) {
        return NextResponse.json({ code: error.code, message: error.message }, { status: error.status, headers: NO_STORE });
      }
      const fail = canonicalPatientReadFailure(error, "تعذّر حفظ اتفاقية المختبر.");
      if (fail) return fail;
      return NextResponse.json({ message: "تعذّر حفظ اتفاقية المختبر." }, { status: 500, headers: NO_STORE });
    }
  }

  const session = await requireSession();
  if (!session || !isAdmin(session.role)) {
    return NextResponse.json({ message: "حفظ اتفاقية المختبر للإدارة وحدها." }, { status: 403, headers: NO_STORE });
  }
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const active = await revalidateSessionInTransaction(session, client);
    if (!active || !isAdmin(active.role)) {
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
    const agreement = await upsertLabAgreementOn(
      client,
      partyId,
      input,
      { userId: userRow.id, username: active.username, displayName: userRow.display_name, role: active.role, isOwner: true },
      { includeCurrency: true },
    );
    await client.query("COMMIT");
    return NextResponse.json({ agreement }, { headers: NO_STORE });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    if (error instanceof LabOperationsCustodyError) {
      return NextResponse.json({ code: error.code, message: error.message }, { status: error.status, headers: NO_STORE });
    }
    return NextResponse.json({ message: "تعذّر حفظ اتفاقية المختبر." }, { status: 500, headers: NO_STORE });
  } finally {
    client.release();
  }
}
