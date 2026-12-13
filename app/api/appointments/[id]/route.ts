import type { ReturnBookingSource } from "@/lib/return-booking-source";
import { NextResponse } from "next/server";
import { JSON_BODY_LIMIT_BYTES } from "@/lib/security-limits";
import { bodyErrorResponse, readJsonBody } from "@/lib/http-body";
import { arriveAppointment, closeBookedAppointment, deleteAppointment, getAppointment, resolvePastBooking } from "@/lib/db";
import { readManualReminderSnapshot, recordManualAppointmentReminder, STALE_MANUAL_REMINDER_MESSAGE } from "@/lib/manual-appointment-reminder";
import { findWaitingCandidatesForSlot } from "@/lib/waiting-list-match";
import { authorizeAppointment } from "@/lib/operational-access";
import { rescheduleAppointment } from "@/lib/book-appointment";
import { requireSession } from "@/lib/session";
import { hasLiveCapability, resolveLiveStaffAccess } from "@/lib/staff-access-server";
import { selectRequestStaffEnvelope } from "@/lib/staff-session-admission";
import { NO_STORE, canonicalWaitingFailure } from "@/lib/canonical-patient-http";
import { commandCanonicalReschedule, parseCanonicalReschedule, commandCanonicalAppointmentMove, parseCanonicalAppointmentMove, CanonicalBookingConflict, CanonicalAppointmentRefusal, commandCanonicalAppointmentDelete } from "@/lib/canonical-appointments";


export const dynamic = "force-dynamic";

/**
 * من ينتظر هذا المكان الذي شغر للتوّ.
 *
 * يُلحق بردّ الإلغاء وعدم الحضور، فيعرف **كلُّ** بابٍ يُغلق موعدًا أنّ في
 * القائمة من يصلح له — لا شاشةُ المواعيد وحدها كما كان. والمطابقة من الوحدة
 * المشتركة لا نسخةً هنا، وتُطبَّق فيها حدودُ الطبيب على ملفّات المرضى.
 *
 * وفشلُه لا يُفشل الإغلاق: الموعد أُغلق فعلًا، والترشيح تحسينٌ فوقه.
 */
async function candidatesForFreedSlot(
  appointmentId: number,
  session: NonNullable<Awaited<ReturnType<typeof requireSession>>>,
): Promise<{ count: number; slot: { date: string; time: string } } | null> {
  try {
    const appointment = await getAppointment(appointmentId);
    if (!appointment) return null;
    const match = await findWaitingCandidatesForSlot({
      appointmentId,
      date: appointment.scheduledDate,
      time: appointment.scheduledTime.slice(0, 5),
    }, { session });
    if (!match || match.candidates.length === 0) return null;
    /* عددٌ وموضعٌ فقط: أسماءُ المنتظرين تُقرأ من مسار قائمة الانتظار بحارسه،
       فلا يصير ردُّ الإلغاء بابًا ثانيًا لبيانات المرضى. */
    return {
      count: match.candidates.length,
      slot: { date: match.slot.date, time: match.slot.time },
    };
  } catch {
    return null;
  }
}

export async function PATCH(request: Request, context: { params: Promise<{ id: string }> }) {
  /* M2 slices 17–18: a canonical envelope moves or reschedules the appointment in one
     admitted `appointments.edit` transaction; it never falls back to the legacy session. */
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  if (selected.kind === "canonical") {
    const { id: canonicalId } = await context.params;
    let canonicalBody: unknown;
    try { canonicalBody = await readJsonBody(request, JSON_BODY_LIMIT_BYTES); } catch (error) { const bounded = bodyErrorResponse(error); if (bounded) return bounded; return NextResponse.json({ code: "invalid_booking_input", message: "طلب غير صالح." }, { status: 400, headers: NO_STORE }); }
    try {
      if ((canonicalBody as Record<string, unknown> | null)?.action === "reschedule") {
        const moved = await commandCanonicalReschedule(selected.handle, Number(canonicalId), parseCanonicalReschedule(canonicalBody));
        return NextResponse.json({ ok: true, appointment: moved.appointment, warning: moved.warning }, { headers: NO_STORE });
      }
      return NextResponse.json(await commandCanonicalAppointmentMove(selected.handle, Number(canonicalId), parseCanonicalAppointmentMove(canonicalBody)), { headers: NO_STORE });
    } catch (error) {
      // The legacy route's shapes: a capacity conflict with its reasons; an engine code.
      if (error instanceof CanonicalBookingConflict) return NextResponse.json({ message: error.conflict.message, conflict: error.conflict }, { status: 409, headers: NO_STORE });
      if (error instanceof CanonicalAppointmentRefusal && error.engineCode) {
        return NextResponse.json({ code: error.engineCode, message: error.message }, { status: error.status, headers: NO_STORE });
      }
      return canonicalWaitingFailure(error, "تعذّر تنفيذ الإجراء. أعد المحاولة.");
    }
  }

  /* الفاعل يُحمل إلى سجلّ الانتقالات: «مَن ألغى هذا الموعد» سؤالٌ يُسأل بعد أسبوع،
     ولا يجيبه سجلٌّ يقول «الاستقبال» عن ستّة أشخاص. */
  const session = await requireSession();
  if (!session) {
    return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401 });
  }
  const { id: rawId } = await context.params;
  const id = Number(rawId);
  if (!Number.isInteger(id) || id <= 0) {
    return NextResponse.json({ message: "رقم الموعد غير صالح." }, { status: 400 });
  }

  /* حارسُ المورد قبل الجسد: «هل معك جلسة؟» لا تكفي — والسؤال «هل هذا المريض لك؟».
     ورقمُ المريض يُحسم من الموعد في الجدول لا ممّا يرسله الطلب. */
  const allowed = await authorizeAppointment(session, id);
  if (!allowed.ok) {
    return NextResponse.json({ message: allowed.message }, { status: allowed.status });
  }

  const liveAccess = await resolveLiveStaffAccess(session);
  if (!liveAccess) {
    return NextResponse.json({ message: "الحساب غير نشط." }, { status: 403 });
  }

  let body: unknown;
  try { body = await readJsonBody(request, JSON_BODY_LIMIT_BYTES); } catch (error) { const bounded = bodyErrorResponse(error); if (bounded) return bounded; return NextResponse.json({ message: "طلب غير صالح." }, { status: 400 }); }
  const action = typeof (body as Record<string, unknown>)?.action === "string"
    ? String((body as Record<string, unknown>).action) : "";
  if (action === "cancel" || action === "no_show") {
    const canCancel =
      liveAccess.effective["appointments.cancel"] ||
      (liveAccess.effective["appointments.edit"] && liveAccess.overrides["appointments.cancel"] !== false);
    if (!canCancel) {
      return NextResponse.json({ message: "لا تملك صلاحية إلغاء المواعيد." }, { status: 403 });
    }
  } else if (!liveAccess.effective["appointments.edit"]) {
    return NextResponse.json({ message: "لا تملك صلاحية تعديل المواعيد." }, { status: 403 });
  }
  /* سببُ الإلغاء — يُقصّ عند حدٍّ معقول: السجلّ لا يُحذف منه، فلا يُترك بابًا لنصٍّ
     بلا حدّ. وغيابه يجعل الطبقة الأدنى تكتب سببها الافتراضي لا أن تُسقط الحقل. */
  const bodyReason = typeof (body as Record<string, unknown>)?.reason === "string"
    ? String((body as Record<string, unknown>).reason).trim().slice(0, 300) || null
    : null;

  try {
    if (action === "arrive") {
      // الوصول يفتح صفًّا في اللوحة — هذا ما يجعل الحجز والانتظار نظامًا واحدًا.
      const ok = await arriveAppointment(id, { actor: session.username, actorRole: session.role });
      if (!ok) {
        return NextResponse.json(
          { message: "سُجّل وصوله بالفعل أو تغيّرت حالة الموعد." },
          { status: 409 },
        );
      }
      return NextResponse.json({ ok: true });
    }
    if (action === "reminded") {
      // إفادة صريحة من الموظف بأنه ذكّر المريض؛ فتح مسودة واتساب لا يستدعي هذا الإجراء.
      const snapshot = readManualReminderSnapshot((body as Record<string, unknown>).snapshot);
      if (!snapshot) return NextResponse.json({ message: "بيانات التذكير المعروض غير صالحة. حدّث القائمة قبل التأكيد." }, { status: 400 });
      const ok = await recordManualAppointmentReminder(id, allowed.patientId, snapshot);
      if (!ok) return NextResponse.json({ message: STALE_MANUAL_REMINDER_MESSAGE }, { status: 409 });
      return NextResponse.json({ ok: true });
    }
    if (action === "cancel" || action === "no_show") {
      /* الحارس في الجملة لا قبلها: الشاشة لا تعرض الزرّين إلا على المحجوز، وجهازان
         يضغطان معًا — «وصل» و«لم يحضر» — كان أحدهما يمحو الآخر بلا أثر. */
      const closed = await closeBookedAppointment(
        id, action === "cancel" ? "cancelled" : "no_show",
        { actor: session.username, actorRole: session.role, reason: bodyReason },
      );
      if (!closed) {
        return NextResponse.json(
          { message: "تغيّرت حالة الموعد — حدّث القائمة." },
          { status: 409 },
        );
      }
      return NextResponse.json({ ok: true, waiting: await candidatesForFreedSlot(id, session) });
    }
    /* نقلُ الموعد — عبر محرّك السعة نفسه، وبسببٍ يُسجَّل.
       وقبل هذا لم يكن في النظام نقلٌ أصلًا: كان يُلغى الموعد ويُحجز غيره، فيُحتسب
       المريض في «الملغى» وهو لم يُلغِ. */
    if (action === "reschedule") {
      const body_ = body as Record<string, unknown>;
      const result = await rescheduleAppointment({
        appointmentId: id,
        date: String(body_.date ?? ""),
        time: String(body_.time ?? ""),
        durationMinutes: body_.durationMinutes == null ? null : Number(body_.durationMinutes),
        serviceId: body_.serviceId === undefined
          ? undefined : (body_.serviceId == null ? null : Number(body_.serviceId)),
        doctorId: body_.doctorId === undefined
          ? undefined : (body_.doctorId == null ? null : Number(body_.doctorId)),
        chairNo: body_.chairNo === undefined
          ? undefined : (body_.chairNo == null ? null : Number(body_.chairNo)),
        nearbyAppointmentConfirmation: typeof body_.nearbyAppointmentConfirmation === "string" ? body_.nearbyAppointmentConfirmation.slice(0, 4096) : null,
        transferToCurrentResponsibleDoctor: body_.transferToCurrentResponsibleDoctor === true,
        returnBookingSource: body_.returnBookingSource as ReturnBookingSource | null | undefined,
        returnBookingOrigin: body_.returnBookingOrigin as ReturnBookingSource | null | undefined,
        returnBookingFingerprint: typeof body_.returnBookingFingerprint === "string" ? body_.returnBookingFingerprint.slice(0, 128) : null,
        reason: bodyReason ?? "",
        overrideReason: typeof body_.overrideReason === "string" ? body_.overrideReason : null,
      }, {
        username: session.username, userId: session.userId,
        role: session.role,
        doctorPartyId: liveAccess.clinicianPartyId,
        /* صلاحيةُ التجاوز من الصلاحيات الحية في القاعدة لا من الطلب. */
        canOverrideCapacity: liveAccess.effective["appointments.override_capacity"] === true,
        channel: "ui",
      });

      if (result.ok) {
        return NextResponse.json({
          ok: true, appointment: result.appointment, warning: result.warning,
        });
      }
      return NextResponse.json(
        { message: result.message, conflict: result.conflict ?? null },
        { status: result.status },
      );
    }

    if (action === "close_done" || action === "close_no_show") {
      // إغلاق موعدٍ مضى من قائمة المعلّقة: «تمّت» أو «لم يحضر».
      const resolved = await resolvePastBooking(
        id, action === "close_done" ? "done" : "no_show",
        { actor: session.username, actorRole: session.role, reason: bodyReason },
      );
      if (!resolved) {
        return NextResponse.json(
          { message: "الموعد لم يعد معلّقًا — حدّث القائمة." },
          { status: 409 },
        );
      }
      return NextResponse.json({
        ok: true,
        waiting: action === "close_no_show"
          ? await candidatesForFreedSlot(id, session) : null,
      });
    }
    return NextResponse.json({ message: "إجراء غير معروف." }, { status: 400 });
  } catch {
    return NextResponse.json({ message: "تعذّر تنفيذ الإجراء. أعد المحاولة." }, { status: 500 });
  }
}

/* حذف موعد نهائيًا — المدير وحده، وللموعد الذي لم يتحول زيارةً بعد. */
export async function DELETE(request: Request, context: { params: Promise<{ id: string }> }) {
  /* M2 slice 19: a canonical envelope deletes under `appointments.cancel` and the
     appointment scope, with the audit row atomic; it never falls back. */
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  if (selected.kind === "canonical") {
    const { id: canonicalId } = await context.params;
    let canonicalReason: string | null = null;
    try {
      const body = await readJsonBody<Record<string, unknown>>(request, JSON_BODY_LIMIT_BYTES);
      if (typeof body?.reason === "string" && body.reason.trim()) canonicalReason = body.reason.trim().slice(0, 300);
    } catch (error) {
      // The reason is optional: an empty or unreadable body means no reason; only an
      // oversized body refuses (413).
      const bounded = bodyErrorResponse(error); if (bounded?.status === 413) return bounded;
    }
    try {
      return NextResponse.json(await commandCanonicalAppointmentDelete(selected.handle, Number(canonicalId), canonicalReason), { headers: NO_STORE });
    } catch (error) {
      return canonicalWaitingFailure(error, "تعذّر حذف الموعد. أعد المحاولة.");
    }
  }

  const session = await requireSession();
  if (!session) {
    return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401 });
  }
  if (!(await hasLiveCapability(session, "appointments.cancel"))) {
    return NextResponse.json({ message: "حذف أو إلغاء المواعيد غير مصرّح به لحسابك." }, { status: 403 });
  }
  const { id: rawId } = await context.params;
  const id = Number(rawId);
  if (!Number.isInteger(id) || id <= 0) {
    return NextResponse.json({ message: "رقم الموعد غير صالح." }, { status: 400 });
  }
  const deletable = await authorizeAppointment(session, id);
  if (!deletable.ok) {
    return NextResponse.json({ message: deletable.message }, { status: deletable.status });
  }

  let reason: string | null = null;
  try {
    const body = (await readJsonBody<Record<string, unknown>>(request, JSON_BODY_LIMIT_BYTES));
    if (typeof body?.reason === "string" && body.reason.trim()) {
      reason = body.reason.trim().slice(0, 300);
    }
  } catch (error) { const bounded = bodyErrorResponse(error); if (bounded) return bounded; /* لا سبب — ليس شرطًا */ }

  try {
    const result = await deleteAppointment(id, { actor: session.username, actorRole: session.role, reason });
    if (!result.ok) {
      if (result.reason === "arrived") {
        return NextResponse.json(
          { message: "صاحب الموعد وصل وتحوّل زيارةً — لا يُحذف، أُنهِ الزيارة أو ألغِ الموعد." },
          { status: 409 },
        );
      }
      return NextResponse.json({ message: "الموعد غير موجود." }, { status: 404 });
    }
    return NextResponse.json({ message: "حُذف الموعد وسُجِّل في التدقيق." });
  } catch {
    return NextResponse.json({ message: "تعذّر حذف الموعد. أعد المحاولة." }, { status: 500 });
  }
}
