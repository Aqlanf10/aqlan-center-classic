import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import { JSON_BODY_LIMIT_BYTES } from "@/lib/security-limits";
import { bodyErrorResponse, readJsonBody } from "@/lib/http-body";
import { CLINIC_TIME_ZONE, PatientCreateReplayConflictError, browsePatients, createPatientWithDuplicateReview, findUserByUsername, getSettings, isPeriodLocked, recordAudit, searchPatients, setPatientOpeningBalance } from "@/lib/db";
import { parseListFilter, parseListSort } from "@/lib/patient-browse";
import { openingBalanceAccess, parseOpeningInput, type OpeningInput } from "@/lib/opening-access";
import { PATIENT_AUDIT_FIELDS, auditSnapshot } from "@/lib/audit-diff";
import { validatePatient } from "@/lib/patient";
import { clinicDateString } from "@/lib/schedule";
import { requireSession } from "@/lib/session";
import { duplicateWarning } from "@/lib/duplicates";
import { isRestrictedRole } from "@/lib/role-routes";
import { resolveLiveStaffAccess } from "@/lib/staff-access-server";
import { selectRequestStaffEnvelope } from "@/lib/staff-session-admission";
import type { VerifiedDurableSession } from "@/lib/staff-durable-session";
import { readCanonicalPatientSearch, readCanonicalPatientBrowse } from "@/lib/canonical-patient-reads";
import { NO_STORE, canonicalPatientReadFailure } from "@/lib/canonical-patient-http";
import { patientNumberIssuanceHeldResponse } from "@/lib/patient-numbering-hold-error";
import { commandCanonicalPatientCreate } from "@/lib/canonical-patient-writes";
import { staffAdmissionRefusal } from "@/lib/staff-capability-editor";
async function canonicalGet(request: Request, handle: VerifiedDurableSession) {
  const params = new URL(request.url).searchParams;
  const term = params.get("q") ?? "";
  try {
    if (term.trim()) {
      const { rows } = await readCanonicalPatientSearch(handle, { kind: "search", term });
      return NextResponse.json(rows, { headers: NO_STORE });
    }
    const page = Math.max(0, Math.floor(Number(params.get("page") ?? 0)) || 0);
    const body = await readCanonicalPatientBrowse(handle, {
      kind: "browse", page, filter: parseListFilter(params.get("filter")), sort: parseListSort(params.get("sort")),
      flag: (params.get("flag") ?? "").trim().slice(0, 30) || null, today: clinicDateString(new Date(), CLINIC_TIME_ZONE),
    });
    return NextResponse.json(body, { headers: NO_STORE });
  } catch (error) {
    return canonicalPatientReadFailure(error, "تعذّر البحث. أعد المحاولة.");
  }
}

const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._:-]{8,128}$/;

function parsePatientCreateIdempotency(
  request: Request,
  source: Record<string, unknown>,
): { ok: true; key?: string } | { ok: false; message: string } {
  const headerRaw = request.headers.get("idempotency-key");
  const headerKey = headerRaw !== null ? headerRaw.trim() : "";
  const bodyKey = typeof source.requestId === "string" ? source.requestId.trim() : "";
  if (headerRaw !== null && !headerKey) {
    return { ok: false, message: "مفتاح منع التكرار غير صالح." };
  }
  if (source.requestId !== undefined && typeof source.requestId !== "string") {
    return { ok: false, message: "معرّف الطلب غير صالح." };
  }
  if (headerKey && bodyKey && headerKey !== bodyKey) {
    return { ok: false, message: "مفتاح منع التكرار في الترويسة يختلف عن معرّف الطلب." };
  }
  const key = headerKey || bodyKey;
  if (!key) return { ok: true };
  if (!IDEMPOTENCY_KEY_RE.test(key)) {
    return { ok: false, message: "مفتاح منع التكرار غير صالح." };
  }
  return { ok: true, key };
}

function patientCreatePayloadSha256(
  input: unknown,
  confirmDuplicate: boolean,
  opening: OpeningInput | null,
): string {
  return createHash("sha256")
    .update(JSON.stringify({ input, confirmDuplicate, opening }))
    .digest("hex");
}

async function canonicalPost(request: Request, handle: VerifiedDurableSession) {
  let body: unknown;
  try { body = await readJsonBody(request, JSON_BODY_LIMIT_BYTES); } catch (error) {
    const bounded = bodyErrorResponse(error); if (bounded) return bounded;
    return NextResponse.json({ message: "طلب غير صالح." }, { status: 400, headers: NO_STORE });
  }
  const source = (body ?? {}) as Record<string, unknown>;
  const idempotency = parsePatientCreateIdempotency(request, source);
  if (!idempotency.ok) {
    return NextResponse.json({ code: "invalid_idempotency_key", message: idempotency.message }, { status: 400, headers: NO_STORE });
  }
  const validation = validatePatient(source, clinicDateString(new Date(), CLINIC_TIME_ZONE));
  if (!validation.ok) {
    return NextResponse.json({ message: validation.message, field: validation.field }, { status: 400, headers: NO_STORE });
  }
  const rawOpening = source.openingBalance;
  if (rawOpening && typeof rawOpening === "object" && String((rawOpening as Record<string, unknown>).amount ?? "").trim()) {
    return NextResponse.json({ code: "opening_balance_not_canonical", field: "openingBalance",
      message: "تسجيل الرصيد السابق لم يُنقل بعد إلى الهوية الموحّدة. أنشئ الملف دون الرصيد، ويُسجَّل الرصيد حين تُنقل شاشة الحساب." },
      { status: 409, headers: NO_STORE });
  }
  try {
    const confirmDuplicate = source.confirmDuplicate === true;
    const payloadSha256 = idempotency.key
      ? patientCreatePayloadSha256(validation.value, confirmDuplicate, null)
      : undefined;
    const result = idempotency.key
      ? await commandCanonicalPatientCreate(handle, validation.value, confirmDuplicate, undefined, {
          idempotencyKey: idempotency.key,
          payloadSha256,
        })
      : await commandCanonicalPatientCreate(handle, validation.value, confirmDuplicate);
    if (result.kind === "duplicates") {
      return NextResponse.json({ message: result.message, duplicates: result.duplicates, disclosed: result.disclosed }, { status: 409, headers: NO_STORE });
    }
    if (result.replayed) {
      return NextResponse.json({ ...result.patient, idempotencyReplayed: true }, { status: 200, headers: NO_STORE });
    }
    return NextResponse.json(result.patient, { status: 201, headers: NO_STORE });
  } catch (error) {
    if (error instanceof PatientCreateReplayConflictError) {
      return NextResponse.json({ code: error.code, message: error.message }, { status: error.status, headers: NO_STORE });
    }
    const held = patientNumberIssuanceHeldResponse(error, NO_STORE);
    if (held) return held;
    const refusal = staffAdmissionRefusal(error);
    if (refusal) return NextResponse.json({ code: refusal.code, message: refusal.message }, { status: refusal.status, headers: NO_STORE });
    return NextResponse.json({ message: "تعذّر حفظ المريض. أعد المحاولة." }, { status: 500, headers: NO_STORE });
  }
}


export const dynamic = "force-dynamic";

const denied = () =>
  NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401 });

const PAGE_SIZE = 25;

export async function GET(request: Request) {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "canonical") return canonicalGet(request, selected.handle);
  if (selected.kind === "denied") return denied();

  const session = await requireSession();
  if (!session) return denied();
  const params = new URL(request.url).searchParams;
  const term = params.get("q") ?? "";

  const liveAccess = await resolveLiveStaffAccess(session);
  if (!liveAccess) return denied();
  const financeBalanceSearch = isRestrictedRole(session.role) && Boolean(liveAccess.effective["finance.patient_balance.view"]);
  if (!liveAccess.effective["patients.view"] && !financeBalanceSearch) {
    return NextResponse.json({ message: "لا تملك صلاحية عرض ملفات المرضى." }, { status: 403 });
  }

  let doctorPartyId: number | null = null;
  if (!financeBalanceSearch) {
    if (liveAccess.patientScope === "none") {
      return NextResponse.json({ message: "نطاق الوصول إلى ملفات المرضى مغلق لحسابك." }, { status: 403 });
    }
    if (liveAccess.patientScope === "own") {
      if (liveAccess.clinicianPartyId === null) {
        return NextResponse.json({ message: "لا يمكنك عرض المرضى دون ربط حسابك بطبيب." }, { status: 403 });
      }
      doctorPartyId = liveAccess.clinicianPartyId;
    }
  } else if (session.role === "doctor") {
    const user = await findUserByUsername(session.username).catch(() => null);
    if (!user || user.isActive !== true || user.id !== session.userId
      || user.username.toLowerCase() !== session.username.toLowerCase()
      || user.role !== session.role) return denied();
  }

  try {
    // Explicit server projection: finance & reception staff never receive clinical fields,
    // even when requesting this API directly rather than through the UI.
    const identityOnly = !liveAccess.effective["clinical.record.view"] || session.role === "reception" || isRestrictedRole(session.role);
    const identitySummary = (patient: { id: number; patientNumber: string; fullName: string; phone: string | null }) => ({
      id: patient.id, patientNumber: patient.patientNumber, fullName: patient.fullName, phone: patient.phone,
    });
    const headers = session.role === "reception" ? { "Cache-Control": "private, no-store" } : undefined;
    if (term.trim()) {
      const rows = await searchPatients(term, 20, doctorPartyId);
      return NextResponse.json(identityOnly ? rows.map(identitySummary) : rows, { headers });
    }

    // بلا كلمة بحث: صفحة من كل المرضى. الحدّ مغلق هنا لا مأخوذ من الطلب — رقم ضخم
    // في `offset` أو `limit` يجرّ الجدول كله إلى هاتف الاستقبال.
    // (PAT-1) المرشّح والترتيب على الخادم — يعملان على كل المرضى لا على الصفحة المعروضة.
    const page = Math.max(0, Math.floor(Number(params.get("page") ?? 0)) || 0);
    const filter = parseListFilter(params.get("filter"));
    const sort = parseListSort(params.get("sort"));
    // (PAT-3) علَمٌ بعينه — نصٌّ قصير يُقارن حرفيًّا بأعلام المريض (مُعامَلٌ لا يُلصق في SQL).
    const flag = (params.get("flag") ?? "").trim().slice(0, 30) || null;
    const { rows, total } = await browsePatients({
      offset: page * PAGE_SIZE, limit: PAGE_SIZE, filter, sort, doctorPartyId, flag,
      today: clinicDateString(new Date(), CLINIC_TIME_ZONE),
    });
    return NextResponse.json({
      // الأدوار المالية والاستقبال: هوية المريض فقط — لا أعمدة القائمة السريرية الإضافية.
      rows: identityOnly ? rows.map(identitySummary) : rows,
      total, page, pageSize: PAGE_SIZE, filter, sort, flag,
    }, { headers });
  } catch {
    return NextResponse.json({ message: "تعذّر البحث. أعد المحاولة." }, { status: 500 });
  }
}

export async function POST(request: Request) {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "canonical") return canonicalPost(request, selected.handle);
  if (selected.kind === "denied") return denied();

  const session = await requireSession();
  if (!session) return denied();
  const liveAccess = await resolveLiveStaffAccess(session);
  if (!liveAccess) return denied();
  if (!liveAccess.isOwner && !liveAccess.effective["patients.create"]) {
    return NextResponse.json(
      { message: "إضافة المرضى غير مصرّح بها بحسب صلاحياتك." },
      { status: 403 },
    );
  }
  let body: unknown;
  try { body = await readJsonBody(request, JSON_BODY_LIMIT_BYTES); } catch (error) { const bounded = bodyErrorResponse(error); if (bounded) return bounded;
    return NextResponse.json({ message: "طلب غير صالح." }, { status: 400 });
  }

  const sourceBody = (body ?? {}) as Record<string, unknown>;
  const idempotency = parsePatientCreateIdempotency(request, sourceBody);
  if (!idempotency.ok) {
    return NextResponse.json({ code: "invalid_idempotency_key", message: idempotency.message }, { status: 400 });
  }

  const today = clinicDateString(new Date(), CLINIC_TIME_ZONE);
  const validation = validatePatient(sourceBody, today);
  if (!validation.ok) {
    return NextResponse.json({ message: validation.message, field: validation.field }, { status: 400 });
  }

  /* (DAY1 — قرار المالك) مريضٌ سابق عليه مبلغٌ من قبل النظام: يُسجَّل رصيده السابق مع
     ملفه في الطلب نفسه — يُتحقق من الصلاحية والمبلغ **قبل** إنشاء الملف فلا يولد ملفٌ
     ناقص؛ والاستقبال يضيف (إن فعّله الإعداد) والمدير يضيف ويعدّل. */
  const rawOpening = sourceBody.openingBalance;
  let opening: OpeningInput | null = null;
  if (rawOpening && typeof rawOpening === "object" && String((rawOpening as Record<string, unknown>).amount ?? "").trim()) {
    const settings = await getSettings().catch(() => null);
    const access = openingBalanceAccess(session.role, settings?.["finance.reception_adds_opening_balance"] === "true");
    if (!access.add) {
      return NextResponse.json({ message: "تسجيل الرصيد السابق ليس من صلاحيتك — اتركه للمدير." }, { status: 403 });
    }
    const parsed = parseOpeningInput(rawOpening as Record<string, unknown>, today);
    if (!parsed.ok) return NextResponse.json({ message: parsed.message, field: "openingBalance" }, { status: 400 });
    if (await isPeriodLocked(parsed.value.asOfDate)) {
      return NextResponse.json({ message: "تاريخ الرصيد السابق في فترة مقفلة. اختر تاريخًا بعد تاريخ الإقفال." }, { status: 409 });
    }
    opening = parsed.value;
  }

  try {
    const confirmed = sourceBody.confirmDuplicate === true;
    const payloadSha256 = idempotency.key
      ? patientCreatePayloadSha256(validation.value, confirmed, opening)
      : undefined;
    const registration = idempotency.key
      ? await createPatientWithDuplicateReview(validation.value, confirmed, {
          actor: session.username,
          actorRole: session.role,
          idempotencyKey: idempotency.key,
          payloadSha256,
        })
      : await createPatientWithDuplicateReview(validation.value, confirmed);
    if (!registration.ok) {
      return NextResponse.json(
        { message: duplicateWarning(registration.duplicates), duplicates: registration.duplicates },
        { status: 409 },
      );
    }
    const created = registration.patient;
    if (!registration.auditRecorded) {
      await recordAudit({
        action: "patient.create",
        entity: "patient", entityId: created.id, entityLabel: `${created.fullName} (${created.patientNumber})`,
        details: { ...auditSnapshot(created as unknown as Record<string, unknown>, PATIENT_AUDIT_FIELDS), تأكيد_رغم_التكرار: confirmed },
        actor: session.username, actorRole: session.role,
      });
    }
    const publicCreated = session.role === "reception"
      ? { id: created.id, patientNumber: created.patientNumber, fullName: created.fullName, phone: created.phone }
      : created;
    if (registration.replayed) {
      return NextResponse.json(
        { ...publicCreated, idempotencyReplayed: true },
        { status: 200, headers: session.role === "reception" ? { "Cache-Control": "private, no-store" } : undefined },
      );
    }
    if (opening) {
      try {
        await setPatientOpeningBalance({
          patientId: created.id, currency: opening.currency, amountMinor: opening.amountMinor,
          asOfDate: opening.asOfDate, note: opening.note, createdBy: session.username, addOnly: true,
        });
        await recordAudit({
          action: "opening_balance.set", entity: "patient", entityId: created.id, entityLabel: created.fullName,
          details: { المبلغ: opening.amountMinor, العملة: opening.currency, التاريخ: opening.asOfDate, ملاحظة: opening.note, عند_التسجيل: true },
          actor: session.username, actorRole: session.role,
        });
      } catch {
        return NextResponse.json({
          ...publicCreated,
          warning: "حُفظ المريض لكن تعذّر حفظ الرصيد السابق — أضفه من ملفه ← الحساب ← «رصيد سابق».",
        }, { status: 201, headers: session.role === "reception" ? { "Cache-Control": "private, no-store" } : undefined });
      }
    }
    return NextResponse.json(
      publicCreated,
      { status: 201, headers: session.role === "reception" ? { "Cache-Control": "private, no-store" } : undefined },
    );
  } catch (error) {
    if (error instanceof PatientCreateReplayConflictError) {
      return NextResponse.json({ code: error.code, message: error.message }, { status: error.status });
    }
    const held = patientNumberIssuanceHeldResponse(error);
    if (held) return held;
    return NextResponse.json({ message: "تعذّر حفظ المريض. أعد المحاولة." }, { status: 500 });
  }
}
