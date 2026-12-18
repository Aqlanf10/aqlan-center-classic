"use client";

import { useReturnBookingContext } from "@/components/useReturnBookingContext";
import { useNearbyBooking } from "@/components/useNearbyBooking";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrivalPanel } from "@/components/ArrivalPanel";
import { AppointmentReminder } from "@/components/AppointmentReminder";
import {
  APPOINTMENT_TYPES,
  clinicDateString,
  dayLoad,
  toMinutes,
  distributeAppointmentsToChairs,
  type Appointment,
  getAppointmentTypeLabel,
  getAppointmentTypeBadge,
} from "@/lib/schedule";
import { CLINIC_ZONE_FALLBACK, resolveClinicZone } from "@/lib/clinicZone";
import { URGENCY_LABEL, describeWindow, type WaitingEntry } from "@/lib/waiting-list";

import { awaitsReminder, friendlyDateLong, bookingConfirmationText, toWhatsAppNumber } from "@/lib/reminders";
import { useChairCount, useSetting } from "@/components/SettingsProvider";
import { useSession } from "@/components/SessionProvider";
import { isAdmin } from "@/lib/roles";
import { PageHeader } from "@/components/PageHeader";
import { hasPendingLabWork } from "@/lib/lab-readiness";
import { QuickAppointmentModal } from "@/components/QuickAppointmentModal";
import { OwnerRecordActionMenu } from "@/components/owner/OwnerRecordActionMenu";

/**
 * المواعيد — إدارة الجدولة، تدفق الحجوزات، والتكامل الفوري مع كراسي العيادة.
 */

/* اليوم بتوقيت العيادة لا بإزاحة الجهاز: الطرح من `toISOString` يعطي يوم الجهاز،
   وجهازٌ على توقيتٍ آخر كان يفتح جدول يومٍ غير اليوم بلا أن يقول ذلك لأحد. */
const LINKABLE_FILTERS = ["all", "booked", "arrived", "done", "no_show", "unreminded", "lab"];

/** تاريخ رابط صالح فعلًا، لا مجرد نص يشبه YYYY-MM-DD. */
function isCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return parsed.getUTCFullYear() === year
    && parsed.getUTCMonth() === month - 1
    && parsed.getUTCDate() === day;
}

function todayLocal(): string {
  return clinicDateString(new Date(), CLINIC_ZONE_FALLBACK);
}

function addDaysToDate(dateStr: string, days: number): string {
  const d = new Date(`${dateStr}T12:00:00`);
  d.setDate(d.getDate() + days);
  const local = new Date(d.getTime() - d.getTimezoneOffset() * 60000);
  return local.toISOString().slice(0, 10);
}

/** المكان الشاغر كما حسمه الخادم — بخدمته المعروفة لا بما خمّنته الشاشة. */
interface FreedSlotInfo {
  date: string;
  time: string;
  durationMinutes: number;
  serviceId: number | null;
  doctorId: number | null;
}

/** مرشَّحٌ ومعه سببُ ترشيحه بالعربية — «لماذا هذا الاسم» تُقرأ ولا تُخمَّن. */
type SlotCandidate = WaitingEntry & { matchReason?: string };

const STATUS_LABEL: Record<string, string> = {
  booked: "محجوز",
  arrived: "وصل بالعيادة",
  done: "مكتمل",
  cancelled: "ملغى",
  no_show: "لم يحضر",
};

const STATUS_COLOR: Record<string, string> = {
  booked: "border-sky-200 bg-sky-50 text-sky-800",
  arrived: "border-emerald-300 bg-emerald-50 text-emerald-800",
  done: "border-slate-200 bg-slate-100 text-slate-700",
  cancelled: "border-slate-200 bg-slate-50 text-slate-400",
  no_show: "border-amber-200 bg-amber-50 text-amber-800",
};

/** الموعد الذي ما زال قادمًا أو حاضرًا — الملغى ومن لم يحضر والمنتهي لا تنبيه لهم. */
function isActiveLabStatus(status: string): boolean {
  return status === "booked" || status === "arrived";
}

/* عقدا نجاح الإجراء مختلفان: PATCH يؤكّد بـ ok:true، أمّا DELETE فيعيد رسالة.
   قابلية تحليل JSON وحدها لا تثبت أنّ الخادم نفّذ الإجراء. */
function isAppointmentPatchSuccess(payload: unknown): boolean {
  return payload !== null && typeof payload === "object" && !Array.isArray(payload)
    && (payload as Record<string, unknown>).ok === true;
}

function isAppointmentDeleteSuccess(payload: unknown): boolean {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return false;
  const message = (payload as Record<string, unknown>).message;
  return typeof message === "string" && message.trim().length > 0;
}

export default function AppointmentsPage() {

  const session = useSession();
  const admin = isAdmin(session?.role);
  const CHAIRS = useChairCount();
  /* ساعات الدوام من الإعدادات لا من افتراضٍ في دالّة الحساب: مركزٌ مسائيّ كان يرى
     حمله نصف حقيقته لأنّ الحساب يفترض يومًا من ١٢ ساعة لم يُهيِّئه أحد. */
  const dayStart = useSetting("clinic.day_start");
  const dayEnd = useSetting("clinic.day_end");
  const today = useMemo(() => todayLocal(), []);
  /* رابطٌ مباشر إلى يومٍ وفلتر: «غدًا · لم يُذكَّر» من بطاقة الشاشة الرئيسية يفتح
     القائمة جاهزةً للجولة — بلا تنقّلٍ ولا ضغطتين إضافيتين. */
  const [date, setDate] = useState(today);
  /* اليوم المعروض الآن — يقرؤه الإجراء بعد انتهاء طلبه ليعرف هل انتقل المستخدم
     إلى يومٍ آخر أثناء الانتظار. */
  const dayOwner = useMemo(() => ({ date }), [date]);
  const committedDayOwner = useRef(dayOwner);
  const dateRef = useRef(today);
  const dateRevisionRef = useRef(0);
  const [dayList, setDayList] = useState<{
    owner: typeof dayOwner; date: string; revision: number; request: number;
    status: "loading" | "ready" | "error"; items: Appointment[]; error: string | null;
    clinicTimeZone?: string;
  } | null>(null);
  /* (P0-D) المريض الذي سُجّل وصوله للتو — تُفتح له لوحة الوصول. */
  const [arrivalPatient, setArrivalPatient] = useState<number | null>(null);

  /* نتيجةُ آخر إجراءٍ مرفوض — حالةٌ مستقلّة عن تحميل القائمة: كانت مشتركة معه،
     فيرفض الخادم الإلغاء ثم يمسح تحديثُ القائمة الناجح سببَ الرفض في اللحظة نفسها.
     لا يمسحها إلا نجاحُ إجراءٍ لاحق أو إخفاؤها يدويًّا. */
  const [actionError, setActionError] = useState<string | null>(null);
  const [hint, setHint] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  /* TD-REG-026 — لا تُسمح لاستجابة تحميل أقدم أن تكتب فوق أحدث يوم.
     الرقم يتزايد مع كل طلب؛ وحده أحدث طلب يملك حق تحديث items/error/loading. */
  const latestLoadRequestRef = useRef(0);
  const mountedRef = useRef(false);
  const readyRequestRef = useRef<number | null>(null);
  // Ownership is checked during render, before the new date's effects run.
  const ownsDayList = dayList?.owner === dayOwner;
  const ready = ownsDayList && dayList.status === "ready";
  const loading = !ownsDayList || dayList.status === "loading";
  const error = ownsDayList ? dayList.error : null;
  const items = useMemo(() => ownsDayList && dayList.status === "ready" ? dayList.items : [], [ownsDayList, dayList]);
  const clinicTimeZone = ready ? dayList.clinicTimeZone ?? CLINIC_ZONE_FALLBACK : CLINIC_ZONE_FALLBACK;

  // Filters & Search
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [urlStateReady, setUrlStateReady] = useState(false);

  /* لا نقرأ window أثناء الـrender: الخادم والمتصفح يبدآن بالحالة نفسها، ثم
     نطبّق الرابط بعد hydration مرةً واحدة. بهذا لا يعيد React بناء الصفحة عند
     فتح بطاقة «غدًا»، ولا نطلب يومًا خاطئًا قبل تطبيق الرابط. */
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const requestedDate = params.get("date");
    const requestedFilter = params.get("filter");
    if (requestedDate && isCalendarDate(requestedDate)) setDate(requestedDate);
    if (requestedFilter && LINKABLE_FILTERS.includes(requestedFilter)) setStatusFilter(requestedFilter);
    setUrlStateReady(true);
  }, []);
  const [doctorFilter, setDoctorFilter] = useState<string>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [viewMode, setViewMode] = useState<"list" | "chairs">("list");
  const [doctors, setDoctors] = useState<{ id: number; name: string }[]>([]);

  // Modal State
  const [showAddModal, setShowAddModal] = useState(false);

  /* مكانٌ شغر للتوّ ومن يصلح له.
     إلغاءُ موعدٍ يترك كرسيًّا فارغًا؛ وقائمةُ الانتظار تعرف من رُدّ من أجل هذا
     الوقت بعينه. وبلا هذا الربط تبقى القائمة سجلًّا يُكتب ولا يُقرأ.

     والمطابقةُ نفسها في الخادم (`lib/waiting-list-match`) لا هنا: كانت هذه
     الشاشة وحدها تعرف كيف يُرشَّح، فكلُّ بابٍ آخر يفتح مكانًا يفتحه صامتًا. */
  const [freed, setFreed] = useState<
    { slot: FreedSlotInfo; candidates: SlotCandidate[]; request: number; dateRevision: number } | null
  >(null);
  const [candidateBusy, setCandidateBusy] = useState<number | null>(null);
  const [candidateNote, setCandidateNote] = useState<string | null>(null);
  const [returnCandidateId, setReturnCandidateId] = useState<number | null>(null);
  const returnCandidate = freed?.candidates.find(candidate => candidate.id === returnCandidateId);
  const returnContext = useReturnBookingContext({ patientId: returnCandidate?.patientId, enabled: !!returnCandidate, locked: candidateBusy !== null });
  const candidateRequestRef = useRef(0);
  const candidateInFlight = useRef(false);
  // A slot belongs to one displayed-day lifetime, including leaving and returning.
  useLayoutEffect(() => {
    mountedRef.current = true;
    committedDayOwner.current = dayOwner;
    // Commit the date fence before browser events can use the previous panel.
    if (dateRef.current !== date) dateRevisionRef.current += 1;
    dateRef.current = date;
    candidateRequestRef.current += 1;
    setFreed(null);
    setCandidateNote(null);
    return () => {
      mountedRef.current = false;
      readyRequestRef.current = null;
      latestLoadRequestRef.current += 1;
      candidateRequestRef.current += 1;
    };
  }, [date, dayOwner]);
  /* نقلُ موعد — يفتح لوحةً صغيرة على الصفّ نفسه. وقبل هذا لم يكن في النظام نقل:
     كان يُلغى الموعد ويُحجز غيره، فيُحتسب المريض «ملغيًا» وهو لم يُلغِ. */
  const [moving, setMoving] = useState<
    { id: number; date: string; time: string; reason: string; transferToCurrentResponsibleDoctor?: boolean } | null
  >(null);

  const moveContext = useReturnBookingContext({ patientId: items.find(item => item.id === moving?.id)?.patientId,
    enabled: moving?.transferToCurrentResponsibleDoctor === true, locked: busy });
  const { bookingFetch, nearbyBookingDialog } = useNearbyBooking(JSON.stringify([date, moving, freed?.slot, session?.username, returnContext.fingerprint, moveContext.fingerprint]));
  const findCandidates = useCallback(async (item: Appointment) => {
    const request = ++candidateRequestRef.current;
    const revision = dateRevisionRef.current;
    setFreed(null);
    setCandidateNote(null);
    try {
      const params = new URLSearchParams({
        date: item.scheduledDate,
        time: item.scheduledTime.slice(0, 5),
        durationMinutes: String(item.durationMinutes),
        /* رقمُ الموعد يُرسَل فيقرأ الخادم **خدمة المكان** من لقطته.
           كانت الشاشة ترسل المدّة بلا خدمة، فيُرشَّح لمكان «تقويم» من ينتظر
           «خلعًا» لمجرّد أنّ الدقائق اتّسعت. */
        appointmentId: String(item.id),
      });
      if (item.serviceId) params.set("serviceId", String(item.serviceId));
      if (item.doctorId) params.set("doctorId", String(item.doctorId));
      const res = await fetch(`/api/waiting-list?${params.toString()}`, { cache: "no-store" });
      if (!res.ok) return;
      const data = await res.json();
      if (request !== candidateRequestRef.current || revision !== dateRevisionRef.current
        || item.scheduledDate !== dateRef.current) return;
      const candidates: SlotCandidate[] = Array.isArray(data?.candidates) ? data.candidates : [];
      const slot: FreedSlotInfo = data?.slot ?? {
        date: item.scheduledDate,
        time: item.scheduledTime.slice(0, 5),
        durationMinutes: item.durationMinutes,
        serviceId: item.serviceId ?? null,
        doctorId: item.doctorId ?? null,
      };
      if (candidates.length > 0) {
        setCandidateNote(null);
        setFreed({ slot, candidates, request, dateRevision: revision });
      }
    } catch {
      /* تعذّر الترشيح لا يُفشل الإلغاء — الموعد أُلغي فعلًا. */
    }
  }, []);

  /* فعلٌ على مرشَّح — تسجيلُ مكالمة أو حجزٌ صريح. والقائمة لا تحجز من تلقاء
     نفسها: هذا يُستدعى بضغطةٍ بعد أن يسمع الموظّف موافقة المريض. */
  const candidateAction = useCallback(async (
    id: number, body: Record<string, unknown>, success: string,
    context: { slot: FreedSlotInfo; request: number; dateRevision: number },
  ) => {
    if (context.request !== candidateRequestRef.current || context.dateRevision !== dateRevisionRef.current
      || context.slot.date !== dateRef.current || candidateInFlight.current) return false;
    if (body.action === "book" && returnCandidateId === id && (!returnContext.ready || !returnContext.isCurrent())) return false;
    candidateInFlight.current = true;
    const request = candidateRequestRef.current;
    const revision = dateRevisionRef.current;
    const isCurrent = () => request === candidateRequestRef.current && revision === dateRevisionRef.current;
    setCandidateBusy(id);
    try {
      const res = await bookingFetch(`/api/waiting-list/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body.action === "book" && returnCandidateId === id ? { ...body, ...returnContext.payload, doctorId: undefined } : body),
      }, () => isCurrent() && (returnCandidateId !== id || returnContext.isCurrent()));
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        if (isCurrent() && body.action === "book" && typeof data?.code === "string" && (data.code.startsWith("return_") || data.code.startsWith("responsibility_"))) {
          setReturnCandidateId(id); returnContext.handleRejection(data);
        }
        if (isCurrent()) setCandidateNote(data?.message ?? "تعذّر تنفيذ الإجراء.");
        return false;
      }
      if (isCurrent()) {
        setCandidateNote(success);
        setFreed((current) => current
          ? { ...current, candidates: current.candidates.filter((one) => one.id !== id) }
          : current);
      }
      return true;
    } catch {
      if (isCurrent()) setCandidateNote("تعذّر الاتصال بالخادم.");
      return false;
    } finally {
      candidateInFlight.current = false;
      setCandidateBusy(null);
    }
  }, [bookingFetch, returnCandidateId, returnContext]);

  useEffect(() => {
    void (async () => {
      try {
        const res = await fetch("/api/parties?kind=doctor");
        if (res.ok) {
          const list = await res.json();
          if (Array.isArray(list)) {
            setDoctors(
              list
                .filter((p: { isActive?: boolean }) => p.isActive !== false)
                .map((p: { id: number; name: string }) => ({ id: p.id, name: p.name })),
            );
          }
        }
      } catch {
        /* ignore */
      }
    })();
  }, []);

  const load = useCallback(async (target: string) => {
    // A stale completion may request a refresh, but cannot revive a retired day.
    if (!mountedRef.current || target !== dateRef.current) return;
    const requestId = ++latestLoadRequestRef.current;
    const revision = dateRevisionRef.current;
    const context = { owner: committedDayOwner.current, date: target, revision, request: requestId };
    const isCurrent = () => mountedRef.current && requestId === latestLoadRequestRef.current
      && target === dateRef.current && revision === dateRevisionRef.current;
    readyRequestRef.current = null;
    setDayList({ ...context, status: "loading", items: [], error: null });
    /* رسالةٌ عربية من عندنا دائمًا: نصّ استثناء المتصفح («Failed to fetch» أو خطأ
       تحليل JSON) لا يُعرض للموظّف. */
    let failure = "تعذّر الاتصال بالخادم لتحديث القائمة.";
    try {
      const response = await fetch(`/api/appointments?date=${target}`, { cache: "no-store" });
      const payload = await response.json().catch(() => undefined);
      if (!response.ok) {
        failure = typeof payload?.message === "string" && payload.message ? payload.message : "تعذّر التحميل.";
        throw new Error(failure);
      }
      if (!Array.isArray(payload) || payload.some((item) => !item || typeof item !== "object"
        || item.scheduledDate !== target || !Number.isInteger(item.id) || item.id <= 0
        || !Number.isInteger(item.patientId) || item.patientId <= 0
        || typeof item.patientName !== "string" || typeof item.scheduledTime !== "string"
        || toMinutes(item.scheduledTime) === null
        || !Number.isInteger(item.durationMinutes) || item.durationMinutes <= 0
        || typeof item.status !== "string" || !Object.hasOwn(STATUS_LABEL, item.status))) {
        failure = "وصل ردٌّ غير صالح من الخادم أثناء تحديث القائمة.";
        throw new Error(failure);
      }

      /* إن بدأ تحميل أحدث أثناء انتظار هذا الطلب فهذه الاستجابة stale:
         لا items ولا error ولا loading يجوز أن تعود بالواجهة إلى يومٍ سابق. */
      if (!isCurrent()) return;
      readyRequestRef.current = requestId;
      setDayList({ ...context, status: "ready", items: payload as Appointment[], error: null,
        clinicTimeZone: resolveClinicZone(response.headers?.get("X-Clinic-Time-Zone")) });
    } catch {
      if (!isCurrent()) return;
      setDayList({ ...context, status: "error", items: [], error: failure });
    }
  }, []);

  useEffect(() => {
    if (!urlStateReady) return;
    void load(date);
  }, [date, load, urlStateReady]);

  const load_ = useMemo(() => dayLoad(items, date, CHAIRS, dayStart, dayEnd), [items, date, CHAIRS, dayStart, dayEnd]);

  const canActOnDay = useCallback(() => !inFlight.current && mountedRef.current && !!dayList
    && dayList.status === "ready" && dayList.date === dateRef.current
    && dayList.revision === dateRevisionRef.current && dayList.request === readyRequestRef.current,
  [dayList]);

  /* تنفيذُ إجراءٍ على موعد ثم تحديثُ القائمة.
     - نتيجةُ الإجراء في actionError، وخطأُ التحديث في error: نجاحُ التحديث لا يمحو
       سببَ الرفض، وفشلُه لا يُخفيه — يظهر الاثنان معًا.
     - لا تُنفَّذ آثار النجاح (`after`) إلا على ردٍّ ناجح صالح.
     - انقطاعُ الشبكة أو ردٌّ غير مفهوم لا يُعَدّ نجاحًا ولا يُعاد إرساله تلقائيًّا.
     - إن انتقل المستخدم إلى يومٍ آخر أثناء الطلب فالردّ قديم: يُحدَّث اليوم المعروض
       الآن، ولا يُعاد المستخدم إلى يومٍ آخر ولا تُفتح لوحاتٌ لسياقٍ تركه. */
  const act = useCallback(
    async (
      run: () => Promise<Response>,
      after?: (context: { current: boolean }) => string | void,
      isSuccess: (payload: unknown) => boolean = isAppointmentPatchSuccess,
    ) => {
      if (!canActOnDay()) return;
      inFlight.current = true;
      const actionDate = dateRef.current;
      const actionDateRevision = dateRevisionRef.current;
      setBusy(true);
      setHint(null);
      let failure: string | null = null;
      let suggestion: string | null = null;
      try {
        const response = await run();
        const payload = await response.json().catch(() => undefined);
        if (!response.ok) {
          failure = typeof payload?.message === "string" && payload.message
            ? payload.message
            : "تعذّر تنفيذ الإجراء.";
          if (typeof payload?.suggestionMessage === "string") suggestion = payload.suggestionMessage;
        } else if (!isSuccess(payload)) {
          failure = "وصل ردٌّ غير صالح من الخادم ولم يتأكّد تنفيذ الإجراء — راجع حالة الموعد في القائمة قبل إعادة المحاولة.";
        }
      } catch {
        failure = "تعذّر الاتصال بالخادم ولم يتأكّد تنفيذ الإجراء — راجع حالة الموعد في القائمة قبل إعادة المحاولة.";
      }

      /* الخروج ثم العودة إلى اليوم نفسه سياقٌ أحدث أيضًا؛ لا يُحيي أثرًا قديمًا. */
      if (!mountedRef.current) { inFlight.current = false; return; }
      const current = dateRef.current === actionDate && dateRevisionRef.current === actionDateRevision;
      let reloadDate = dateRef.current;
      if (failure === null) {
        setActionError(null);
        reloadDate = after?.({ current }) || reloadDate;
      } else {
        setActionError(current ? failure : `${failure} (الإجراء على مواعيد ${friendlyDateLong(actionDate)})`);
        if (suggestion && current) setHint(suggestion);
      }
      try {
        await load(reloadDate);
      } finally {
        inFlight.current = false;
        if (mountedRef.current) setBusy(false);
      }
    },
    [load, canActOnDay],
  );

  /* تنفيذُ النقل. والتاريخُ المعروض يتبع الموعد: إن نُقل إلى يومٍ آخر انتقلت
     الشاشة إليه، وإلّا بقي المستخدم ينظر إلى يومٍ لم يعد فيه الموعد ويظنّه ضاع. */
  const submitMove = async (item: Appointment) => {
    if (!moving || moving.id !== item.id) return;
    const target = { date: moving.date, time: moving.time, reason: moving.reason.trim() };
    if (target.reason.length < 3 || !target.date || !target.time
      || (moving.transferToCurrentResponsibleDoctor && (!moveContext.ready || !moveContext.isCurrent()))) return;
    await act(
      async () => {
        const response = await bookingFetch(`/api/appointments/${item.id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "reschedule",
            date: target.date,
            time: target.time,
            reason: target.reason,
            ...(moving.transferToCurrentResponsibleDoctor ? { transferToCurrentResponsibleDoctor: true, ...moveContext.payload } : {}),
          }),
        }, () => !moving.transferToCurrentResponsibleDoctor || moveContext.isCurrent());
        if (!response.ok && moving.transferToCurrentResponsibleDoctor) moveContext.handleRejection(await response.clone().json().catch(() => null));
        return response;
      },
      ({ current }) => {
        setMoving(null);
        /* نُقل الموعد، لكنّ المستخدم انتقل أثناء الطلب إلى يومٍ آخر: لا نسحبه منه. */
        if (!current) return;
        if (target.date !== date) setDate(target.date);
        /* act() يعيد تحميل يوم الهدف نفسه؛ لا يستخدم closure لليوم القديم. */
        return target.date;
      },
    );
  };

  // إدخال فوري للكرسي وقائمة الانتظار اليومية
  const handleDirectArrival = async (item: Appointment) => {
    await act(async () => {
      // تحديث حالة الموعد إلى arrived (والذي يفتح زيارة سريرية فورية في الطابور ذرّياً مع طبيبها)
      return fetch(`/api/appointments/${item.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "arrive" }),
      });
    }, ({ current }) => {
      /* (P0-D) لوحة الوصول المالية بعد الوصول — معلومةٌ واقتراح، لا شرط للدخول. */
      if (current && item.patientId) setArrivalPatient(item.patientId);
    });
  };

  const filteredItems = useMemo(() => {
    const q = searchQuery.toLowerCase().trim();
    return items.filter((item) => {
      const matchStatus = statusFilter === "all"
        || (statusFilter === "unreminded" ? awaitsReminder(item)
          : statusFilter === "lab" ? isActiveLabStatus(item.status) && hasPendingLabWork(item.labReadiness)
            : item.status === statusFilter);
      const matchDoctor = doctorFilter === "all" || String(item.doctorId) === doctorFilter;
      // Match the full label staff chose at booking as well as the compact
      // badge. Only exact stored types/labels are matched to the existing list.
      const recordedType = typeof item.appointmentType === "string" ? item.appointmentType : "";
      const type = q ? APPOINTMENT_TYPES.find(({ id, label, shortLabel }) =>
        recordedType === id || recordedType === label || recordedType === shortLabel
      ) : undefined;
      const matchSearch =
        !q ||
        item.patientName.toLowerCase().includes(q) ||
        (item.patientPhone ?? "").includes(q) ||
        (item.note ?? "").toLowerCase().includes(q) ||
        (item.doctorName ?? "").toLowerCase().includes(q) ||
        (type?.shortLabel ?? recordedType).toLowerCase().includes(q) ||
        (type?.label ?? "").toLowerCase().includes(q);
      return matchStatus && matchDoctor && matchSearch;
    });
  }, [items, statusFilter, doctorFilter, searchQuery]);

  /* مواعيد اليوم النشطة التي تنتظر عمل مختبر لم يصل — لشريط التنبيه أعلى القائمة. */
  const labPendingCount = useMemo(
    () => items.filter((item) => isActiveLabStatus(item.status) && hasPendingLabWork(item.labReadiness)).length,
    [items],
  );

  const chairSchedules = useMemo(
    () => distributeAppointmentsToChairs(filteredItems, date, CHAIRS),
    [filteredItems, date, CHAIRS],
  );

  return (
    <main className="mx-auto max-w-5xl p-4 pb-24">
      {nearbyBookingDialog}
      <PageHeader
        title="جدول المواعيد والعيادات"
        subtitle="حجز وإدارة المواعيد مع التحويل الفوري لقائمة الانتظار وكراسي العلاج"
      >
        <div className="flex flex-wrap items-center gap-2">
          {/* محول نمط العرض بين القائمة والأجندة */}
          <div className="inline-flex rounded-xl border border-slate-200 bg-white p-0.5 shadow-xs">
            <button
              type="button"
              onClick={() => setViewMode("list")}
              className={`rounded-lg px-2.5 py-1.5 text-xs font-black transition-all ${
                viewMode === "list" ? "bg-navy-800 text-white shadow-xs" : "text-slate-600 hover:bg-slate-50"
              }`}
            >
              📋 قائمة
            </button>
            <button
              type="button"
              onClick={() => setViewMode("chairs")}
              className={`rounded-lg px-2.5 py-1.5 text-xs font-black transition-all ${
                viewMode === "chairs" ? "bg-navy-800 text-white shadow-xs" : "text-slate-600 hover:bg-slate-50"
              }`}
            >
              🪑 كراسي ({CHAIRS})
            </button>
          </div>

          <button
            type="button"
            onClick={() => setShowAddModal(true)}
            className="rounded-xl bg-brand-orange px-4 py-2 text-xs font-extrabold text-white shadow-xs transition-opacity hover:opacity-90"
          >
            + حجز موعد جديد
          </button>
        </div>
      </PageHeader>

      {/* شريط اختيار التاريخ والتنقل السريع */}
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-slate-200 bg-white p-3 shadow-xs">
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => setDate(addDaysToDate(date, -1))}
            className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-bold text-slate-700 hover:bg-slate-100"
          >
            ‹ اليوم السابق
          </button>

          <button
            type="button"
            onClick={() => setDate(today)}
            className={`rounded-xl px-3 py-1.5 text-xs font-bold transition-all ${
              date === today
                ? "bg-navy-800 text-white shadow-xs"
                : "border border-slate-200 bg-white text-slate-700 hover:bg-slate-50"
            }`}
          >
            اليوم ({today})
          </button>

          <button
            type="button"
            onClick={() => setDate(addDaysToDate(today, 1))}
            className={`rounded-xl px-3 py-1.5 text-xs font-bold transition-all ${
              date === addDaysToDate(today, 1)
                ? "bg-navy-800 text-white shadow-xs"
                : "border border-slate-200 bg-white text-slate-700 hover:bg-slate-50"
            }`}
          >
            غداً
          </button>

          <button
            type="button"
            onClick={() => setDate(addDaysToDate(today, 2))}
            className={`rounded-xl px-3 py-1.5 text-xs font-bold transition-all ${
              date === addDaysToDate(today, 2)
                ? "bg-navy-800 text-white shadow-xs"
                : "border border-slate-200 bg-white text-slate-700 hover:bg-slate-50"
            }`}
          >
            بعد غد
          </button>

          <button
            type="button"
            onClick={() => setDate(addDaysToDate(date, 1))}
            className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-bold text-slate-700 hover:bg-slate-100"
          >
            اليوم التالي ›
          </button>
        </div>

        <div className="flex items-center gap-2">
          <input
            type="date"
            value={date}
            onChange={(e) => setDate(e.target.value)}
            className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-extrabold text-navy-900 outline-none focus:border-navy-800"
          />
        </div>
      </div>

      {/* شريط مؤشر حمولة اليوم وسعة الكراسي: المجهول ليس سعةً فارغة. */}
      {ready ? <div
        data-day-load="ready"
        className={`mb-4 rounded-2xl border p-3.5 shadow-xs transition-colors ${
          load_.percent >= 90
            ? "border-red-300 bg-red-50"
            : load_.percent >= 70
            ? "border-amber-300 bg-amber-50"
            : "border-slate-200 bg-white"
        }`}
      >
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-extrabold">
          <span className="text-navy-900">
            📊 استيعاب المواعيد ليوم {friendlyDateLong(date)}:{" "}
            <span className="text-navy-800">
              {load_.booked} {load_.booked === 1 ? "موعد" : "مواعيد"}
            </span>
          </span>
          <span className="text-slate-600">
            {Math.round((load_.bookedMinutes / 60) * 10) / 10} ساعة محجوزة من إجمالي طاقة {Math.round(load_.capacityMinutes / 60)} ساعة ({CHAIRS} كراسي)
          </span>
        </div>
        <div className="mt-2 h-2.5 w-full overflow-hidden rounded-full bg-slate-200">
          <div
            className={`h-full transition-all duration-300 ${
              load_.percent >= 90 ? "bg-red-500" : load_.percent >= 70 ? "bg-amber-500" : "bg-emerald-500"
            }`}
            style={{ width: `${Math.min(100, load_.percent)}%` }}
          />
        </div>
      </div> : (
        <div data-day-load="unknown" role="status" className="mb-4 rounded-2xl border border-slate-200 bg-white p-3.5 text-xs font-bold text-slate-500">
          {loading ? "جارٍ تحميل استيعاب اليوم…" : "استيعاب اليوم غير متاح حتى تُحمّل المواعيد بنجاح."}
        </div>
      )}

      {freed && (
        <div
          role="alert"
          data-freed-slot={freed.slot.time}
          className="mb-3 rounded-2xl border border-emerald-300 bg-emerald-50 p-3.5"
        >
          <div className="flex items-start justify-between gap-2">
            <div>
              <p className="text-xs font-black text-emerald-900">
                شغر مكانٌ في {freed.slot.time} — وهؤلاء ينتظرونه
              </p>
              <p className="mt-0.5 text-[11px] text-emerald-800">
                اتّصل بهم بالترتيب، وسجّل نتيجة كلّ مكالمة. و«احجز له» بعد أن يوافق
                المريض — يمرّ بمحرّك السعة كأيّ حجز، فلا يُفرض عليه موعدٌ لم يؤكّده.
              </p>
            </div>
            <button
              type="button"
              onClick={() => { candidateRequestRef.current += 1; setFreed(null); setCandidateNote(null); }}
              aria-label="إخفاء"
              className="rounded-lg p-1 text-emerald-800 hover:bg-emerald-100"
            >
              ✕
            </button>
          </div>

          {candidateNote && (
            <p role="status" className="mt-2 rounded-xl border border-emerald-200 bg-white px-3 py-1.5 text-[11px] font-bold text-emerald-900">
              {candidateNote}
            </p>
          )}

          <ul className="mt-2 space-y-1.5">
            {freed.candidates.slice(0, 5).map((candidate) => (
              <li
                key={candidate.id}
                data-candidate={candidate.id}
                className="rounded-xl border border-emerald-200 bg-white px-3 py-2"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-bold text-navy-900">
                    {candidate.patientName}
                    {/* «نودي سابقًا» ظاهرةٌ هنا: من اتُّصل به يبقى مرشَّحًا (قد يكون
                        لم يردّ)، لكنّ الاستقبال يجب أن تعرف أنها كلّمته قبل أن
                        تعاود — وإلا بدت القائمة كأنها تدور على الاسم نفسه. */}
                    {candidate.status === "offered" && (
                      <span
                        data-offered="1"
                        className="mr-2 rounded-lg border border-sky-300 bg-sky-50 px-1.5 py-0.5 text-[10px] font-bold text-sky-800"
                      >
                        نودي سابقًا
                      </span>
                    )}
                    <span className="mr-2 text-[10px] font-semibold text-slate-600">
                      {URGENCY_LABEL[candidate.urgency]} · {describeWindow(candidate)}
                    </span>
                  </span>
                  {candidate.patientPhone && (
                    <a
                      href={`tel:${candidate.patientPhone}`}
                      dir="ltr"
                      className="text-xs font-bold text-emerald-800 underline"
                    >
                      {candidate.patientPhone}
                    </a>
                  )}
                </div>

                {/* سببُ الترشيح — يأتي من الخادم مُفسَّرًا: «نفس الخدمة · الطبيب
                    المفضّل · ينتظر منذ ١٢ يومًا». وترتيبٌ بلا سببٍ ظاهر يُخمَّن. */}
                {candidate.matchReason && (
                  <p data-match-reason={candidate.id} className="mt-1 text-[10px] font-semibold text-emerald-900">
                    {candidate.matchReason}
                  </p>
                )}

                {returnCandidateId === candidate.id ? returnContext.view : null}
                <div className="mt-1.5 flex flex-wrap gap-1.5">
                  <button
                    type="button"
                    data-action="book-candidate"
                    disabled={candidateBusy !== null || (returnCandidateId === candidate.id && !returnContext.ready)}
                    onClick={() => void (async () => {
                      const booked = await candidateAction(candidate.id, {
                        action: "book",
                        date: freed.slot.date,
                        time: freed.slot.time,
                        durationMinutes: freed.slot.durationMinutes,
                        serviceId: freed.slot.serviceId,
                        doctorId: freed.slot.doctorId,
                      }, `حُجز الموعد لـ${candidate.patientName ?? "المريض"}.`, freed);
                      if (booked) await load(dateRef.current);
                    })()}
                    className="rounded-lg bg-emerald-700 px-2.5 py-1 text-[11px] font-bold text-white hover:bg-emerald-800 disabled:opacity-50"
                  >
                    احجز له
                  </button>
                  <button
                    type="button"
                    data-action="candidate-no-answer"
                    disabled={candidateBusy !== null}
                    onClick={() => void candidateAction(candidate.id, {
                      action: "contact", outcome: "no_answer", channel: "phone",
                      slotDate: freed.slot.date, slotTime: freed.slot.time,
                    }, "سُجّل: لم يردّ.", freed)}
                    className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                  >
                    لم يردّ
                  </button>
                  <button
                    type="button"
                    data-action="candidate-declined"
                    disabled={candidateBusy !== null}
                    onClick={() => void candidateAction(candidate.id, {
                      action: "contact", outcome: "declined_slot", channel: "phone",
                      slotDate: freed.slot.date, slotTime: freed.slot.time,
                    }, "سُجّل: اعتذر عن هذا الوقت — ويبقى في القائمة لغيره.", freed)}
                    className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                  >
                    اعتذر عن هذا الوقت
                  </button>
                </div>
              </li>
            ))}
          </ul>
          <a href="/waiting-list" className="mt-2 inline-block text-[11px] font-bold text-emerald-900 underline">
            فتح قائمة الانتظار كاملةً
          </a>
        </div>
      )}

      {actionError ? (
        <div
          role="alert"
          data-action-error
          className="mb-3 flex items-start justify-between gap-2 rounded-xl border border-red-200 bg-red-50 px-4 py-2 text-xs font-bold text-red-700"
        >
          <p className="min-w-0 break-words">{actionError}</p>
          <button
            type="button"
            onClick={() => setActionError(null)}
            aria-label="إخفاء رسالة الإجراء"
            className="shrink-0 rounded-lg px-1.5 text-red-700 hover:bg-red-100"
          >
            ✕
          </button>
        </div>
      ) : null}
      {error ? (
        <p role="alert" data-load-error className="mb-3 rounded-xl border border-red-200 bg-red-50 px-4 py-2 text-xs font-bold text-red-700">
          {actionError ? "وتعذّر أيضًا تحديث القائمة — أُخفيت المواعيد حتى ينجح التحميل: " : null}
          {error}
        </p>
      ) : null}
      {hint ? (
        <p className="mb-3 rounded-xl border border-blue-200 bg-blue-50 px-4 py-2 text-xs font-bold text-blue-800">
          💡 {hint}
        </p>
      ) : null}

      {labPendingCount > 0 ? (
        <p data-lab-readiness-summary className="mb-3 rounded-xl border border-amber-300 bg-amber-50 px-4 py-2 text-xs font-bold text-amber-900">
          🧪 {labPendingCount === 1 ? "موعدٌ واحد" : `${labPendingCount} مواعيد`} في هذا اليوم {labPendingCount === 1 ? "ينتظر" : "تنتظر"} عملَ مختبرٍ لم يصل —
          اتصل بالمختبر أو انقل الموعد قبل أن يأتي المريض.
        </p>
      ) : null}

      {/* شريط الفلترة والبحث في جدول اليوم */}
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 max-w-full flex flex-wrap items-center gap-1.5">
          {["all", "booked", "arrived", "done", "no_show"].map((st) => {
            const count = st === "all" ? items.length : items.filter((i) => i.status === st).length;
            const isSelected = statusFilter === st;
            return (
              <button
                key={st}
                type="button"
                onClick={() => setStatusFilter(st)}
                className={`rounded-xl px-3 py-1.5 text-xs font-bold transition-all ${
                  isSelected
                    ? "bg-navy-800 text-white shadow-xs"
                    : "border border-slate-200 bg-white text-slate-600 hover:bg-slate-50"
                }`}
              >
                {st === "all" ? "جميع الحالات" : STATUS_LABEL[st]} ({ready ? count : "؟"})
              </button>
            );
          })}
          {/* فلترا العمل: من ينتظر تذكيره (جولة المساء على الغد)، ومن ينتظر تركيبته. */}
          {([
            ["unreminded", "💬 لم يُذكَّر", items.filter(awaitsReminder).length],
            ["lab", "🧪 تنتظر التركيبة", labPendingCount],
          ] as const).map(([key, label, count]) => (
            <button
              key={key}
              type="button"
              data-filter={key}
              onClick={() => setStatusFilter(key)}
              className={`rounded-xl px-3 py-1.5 text-xs font-bold transition-all ${
                statusFilter === key
                  ? "bg-navy-800 text-white shadow-xs"
                  : count > 0
                    ? "border border-amber-300 bg-amber-50 text-amber-900 hover:bg-amber-100"
                    : "border border-slate-200 bg-white text-slate-600 hover:bg-slate-50"
              }`}
            >
              {label} ({ready ? count : "؟"})
            </button>
          ))}

          {doctors.length > 0 && (
            <select
              value={doctorFilter}
              onChange={(e) => setDoctorFilter(e.target.value)}
              className="min-w-0 max-w-full rounded-xl border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-bold text-navy-900 outline-none focus:border-navy-800"
            >
              <option value="all">👨‍⚕️ جميع الأطباء</option>
              {doctors.map((d) => (
                <option key={d.id} value={String(d.id)}>
                  د. {d.name}
                </option>
              ))}
            </select>
          )}
        </div>

        <input
          type="search"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          placeholder="🔍 بحث في مواعيد اليوم…"
          className="w-full sm:w-56 rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs outline-none focus:border-navy-800"
        />
      </div>

      {/* قائمة المواعيد المجدولة */}
      <section aria-label="مواعيد اليوم">
        {loading ? (
          <p className="rounded-2xl border border-slate-200 bg-white p-8 text-center text-xs text-slate-400">
            جارٍ تحميل المواعيد…
          </p>
        ) : error ? (
          <p className="rounded-2xl border border-slate-200 bg-white p-8 text-center text-xs text-slate-500">
            لم تُحمّل مواعيد هذا اليوم. <button type="button" onClick={() => void load(date)} className="font-bold underline">إعادة المحاولة</button>
          </p>
        ) : items.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-slate-200 bg-white p-8 text-center text-xs text-slate-400">
            لا توجد أي مواعيد محجوزة في هذا اليوم ({friendlyDateLong(date)}).
          </div>
        ) : filteredItems.length === 0 ? (
          <p className="rounded-2xl border border-slate-200 bg-white p-8 text-center text-xs text-slate-400">
            لا توجد مواعيد مطابقة لفلتر البحث.
          </p>
        ) : viewMode === "list" ? (
          <ul className="space-y-2.5">
            {filteredItems.map((item) => (
              <li
                key={item.id}
                data-appointment={item.id}
                className={`rounded-2xl border p-3.5 transition-all ${
                  item.status === "cancelled" || item.status === "no_show"
                    ? "border-slate-200 bg-slate-50 opacity-60"
                    : "border-slate-200 bg-white shadow-2xs hover:border-slate-300"
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-3">
                    <span className="rounded-xl bg-navy-800 px-3 py-1.5 text-xs font-black text-white">
                      {item.scheduledTime}
                    </span>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <a
                          href={`/patients/${item.patientId}`}
                          className="truncate text-sm font-black text-navy-900 hover:text-navy-700"
                        >
                          {item.patientName}
                        </a>
                        {item.appointmentType ? (
                          <span
                            className={`rounded-lg border px-2 py-0.5 text-[10px] font-extrabold ${getAppointmentTypeBadge(
                              item.appointmentType,
                            )}`}
                          >
                            {getAppointmentTypeLabel(item.appointmentType)}
                          </span>
                        ) : null}
                        {item.doctorName ? (
                          <span className="inline-flex items-center gap-1 rounded-lg border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-[10px] font-extrabold text-indigo-700">
                            <span>👨‍⚕️</span>
                            <span>د. {item.doctorName}</span>
                          </span>
                        ) : null}
                        <span
                          className={`rounded-lg border px-2 py-0.5 text-[10px] font-bold ${
                            STATUS_COLOR[item.status] ?? "bg-slate-100 text-slate-700"
                          }`}
                        >
                          {STATUS_LABEL[item.status] ?? item.status}
                        </span>
                        <LabReadinessChip item={item} />
                      </div>
                      <p className="mt-0.5 text-xs text-slate-500">
                        {item.durationMinutes} دقيقة
                        {item.patientPhone ? ` · 📞 ${item.patientPhone}` : ""}
                        {item.note ? ` · 📝 ${item.note}` : ""}
                      </p>
                      <LabReadinessReasons item={item} />
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    {item.status === "booked" || item.status === "no_show" ? (
                      <>
                        <AppointmentReminder
                          item={item}
                          clinicTimeZone={clinicTimeZone}
                          busy={busy}
                          isCurrent={canActOnDay}
                          onConfirmed={(snapshot) =>
                            act(() =>
                              fetch(`/api/appointments/${item.id}`, {
                                method: "PATCH",
                                headers: { "Content-Type": "application/json" },
                                body: JSON.stringify({ action: "reminded", snapshot }),
                              }),
                            )
                          }
                        />
                        <ConfirmationButton item={item} />
                      </>
                    ) : null}

                    {item.status === "booked" ? (
                      <>
                        <button
                          onClick={() => handleDirectArrival(item)}
                          disabled={busy}
                          className="rounded-xl bg-emerald-600 px-3 py-1.5 text-xs font-extrabold text-white hover:bg-emerald-700 disabled:opacity-40"
                          title="تسجيل وصول المريض وإرساله لقائمة الانتظار مباشرة"
                        >
                          🪑 وصل للعيادة
                        </button>
                        <button
                          data-action="reschedule"
                          onClick={() => setMoving({
                            id: item.id,
                            date: item.scheduledDate,
                            time: item.scheduledTime.slice(0, 5),
                            reason: "",
                          })}
                          disabled={busy}
                          className="rounded-xl border border-sky-300 bg-sky-50 px-3 py-1.5 text-xs font-bold text-sky-800 hover:bg-sky-100 disabled:opacity-40"
                          title="نقل الموعد إلى وقتٍ آخر بلا إلغائه"
                        >
                          نقل الموعد
                        </button>
                        <button
                          onClick={() =>
                            act(() =>
                              fetch(`/api/appointments/${item.id}`, {
                                method: "PATCH",
                                headers: { "Content-Type": "application/json" },
                                body: JSON.stringify({ action: "no_show" }),
                              }),
                              ({ current }) => { if (current) void findCandidates(item); },
                            )
                          }
                          disabled={busy}
                          className="rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-bold text-slate-600 hover:bg-slate-50 disabled:opacity-40"
                        >
                          لم يحضر
                        </button>
                        <button
                          onClick={() =>
                            act(() =>
                              fetch(`/api/appointments/${item.id}`, {
                                method: "PATCH",
                                headers: { "Content-Type": "application/json" },
                                body: JSON.stringify({ action: "cancel" }),
                              }),
                              ({ current }) => { if (current) void findCandidates(item); },
                            )
                          }
                          disabled={busy}
                          className="rounded-xl border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-bold text-red-500 hover:bg-red-50 disabled:opacity-40"
                        >
                          إلغاء
                        </button>
                      </>
                    ) : null}

                    {/* حذف الموعد نهائيًا — المدير وحده (الملغى والمحجوز غير الواصل). */}
                    {admin && (item.status === "booked" || item.status === "cancelled" || item.status === "no_show") ? (
                      <button
                        onClick={() => {
                          if (
                            !window.confirm(
                              `حذف موعد ${item.patientName} نهائيًا؟\nالحذف يمحو الموعد من الجدول ويُسجَّل في التدقيق — بلا تراجع.`,
                            )
                          )
                            return;
                          void act(() =>
                            fetch(`/api/appointments/${item.id}`, {
                              method: "DELETE",
                              headers: { "Content-Type": "application/json" },
                              body: JSON.stringify({ reason: "حذف من صفحة المواعيد" }),
                            }),
                            undefined,
                            isAppointmentDeleteSuccess,
                          );
                        }}
                        disabled={busy}
                        className="rounded-xl border border-slate-200 bg-white px-2.5 py-1.5 text-[11px] font-bold text-slate-500 hover:border-red-200 hover:bg-red-50 hover:text-red-700 disabled:opacity-40"
                        title="حذف الموعد نهائيًا — للمدير؛ يُسجَّل في سجل التدقيق"
                      >
                        🗑 حذف
                      </button>
                    ) : null}
                    <OwnerRecordActionMenu
                      entityKind="appointment"
                      entityId={item.id}
                      entityLabel={`${item.patientName} (${item.scheduledDate} ${item.scheduledTime.slice(0, 5)})`}
                      onCompleted={() => void load(date)}
                      onTriggerAlternative={() =>
                        act(() =>
                          fetch(`/api/appointments/${item.id}`, {
                            method: "PATCH",
                            headers: { "Content-Type": "application/json" },
                            body: JSON.stringify({ action: "cancel" }),
                          }),
                          ({ current }) => { if (current) void findCandidates(item); },
                        )
                      }
                    />
                  </div>
                </div>

                {/* لوحةُ النقل — على الصفّ نفسه لا في نافذةٍ منفصلة: الموظّفة ترى
                    الموعد الذي تنقله وهي تكتب وقته الجديد. والسببُ إلزاميّ لأنّ
                    الخادم يرفض بدونه، فلا يُرسَل طلبٌ يُعرف رفضُه سلفًا. */}
                {moving?.id === item.id ? (
                  <div className="mt-3 rounded-2xl border border-sky-200 bg-sky-50/70 p-3">
                    <p className="text-xs font-black text-sky-900">
                      نقل موعد {item.patientName}
                    </p>
                    <p className="mt-0.5 text-[11px] font-bold text-slate-500">
                      من {friendlyDateLong(item.scheduledDate)} — {item.scheduledTime.slice(0, 5)}
                      {" · "}
                      {item.durationMinutes} دقيقة (تبقى المدّة والخدمة كما حُجزت)
                    </p>

                    <div className="mt-2.5 grid grid-cols-1 gap-2 sm:grid-cols-2">
                      <label className="block">
                        <span className="text-[11px] font-bold text-slate-600">التاريخ الجديد</span>
                        <input
                          type="date"
                          value={moving.date}
                          onChange={(event) =>
                            setMoving((prev) => (prev ? { ...prev, date: event.target.value } : prev))
                          }
                          className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs outline-none focus:border-sky-500"
                        />
                      </label>
                      <label className="block">
                        <span className="text-[11px] font-bold text-slate-600">الوقت الجديد</span>
                        <input
                          type="time"
                          value={moving.time}
                          onChange={(event) =>
                            setMoving((prev) => (prev ? { ...prev, time: event.target.value } : prev))
                          }
                          className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs outline-none focus:border-sky-500"
                        />
                      </label>
                    </div>

                    <label className="mt-3 flex items-center gap-2 text-xs font-bold text-slate-700">
                      <input type="checkbox" aria-label="نقل إلى الطبيب المسؤول الحالي" checked={moving.transferToCurrentResponsibleDoctor === true} disabled={busy}
                        onChange={event => setMoving(previous => previous ? { ...previous, transferToCurrentResponsibleDoctor: event.target.checked } : previous)} />
                      نقل إلى الطبيب المسؤول الحالي (اختياري)
                    </label>
                    <p className="mt-1 text-[11px] text-slate-600">نقل التاريخ أو الوقت وحده يُبقي الطبيب المسجّل في الموعد دون تغيير.</p>
                    {moving.transferToCurrentResponsibleDoctor ? moveContext.view : null}
                    <label className="mt-2 block">
                      <span className="text-[11px] font-bold text-slate-600">
                        سبب النقل (إلزامي — يُحفظ في سجلّ التدقيق)
                      </span>
                      <input
                        type="text"
                        data-field="reschedule-reason"
                        value={moving.reason}
                        onChange={(event) =>
                          setMoving((prev) => (prev ? { ...prev, reason: event.target.value } : prev))
                        }
                        placeholder="مثال: طلب المريض تأجيل الموعد"
                        className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs outline-none focus:border-sky-500"
                      />
                    </label>

                    <div className="mt-2.5 flex flex-wrap items-center gap-2">
                      <button
                        data-action="reschedule-submit"
                        onClick={() => void submitMove(item)}
                        disabled={busy || moving.reason.trim().length < 3 || !moving.date || !moving.time || (moving.transferToCurrentResponsibleDoctor === true && !moveContext.ready)}
                        className="rounded-xl bg-sky-700 px-3 py-1.5 text-xs font-extrabold text-white hover:bg-sky-800 disabled:opacity-40"
                      >
                        تأكيد النقل
                      </button>
                      <button
                        data-action="reschedule-cancel"
                        onClick={() => setMoving(null)}
                        disabled={busy}
                        className="rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-bold text-slate-600 hover:bg-slate-50 disabled:opacity-40"
                      >
                        تراجع
                      </button>
                      {moving.reason.trim().length < 3 ? (
                        <span className="text-[11px] font-bold text-slate-400">
                          اكتب سبب النقل أوّلًا.
                        </span>
                      ) : null}
                    </div>
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        ) : (
          /* عرض أجندة الكراسي المتزامنة */
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            {chairSchedules.map((cs) => (
              <div key={cs.chair} className="rounded-2xl border border-slate-200 bg-white p-4 shadow-xs">
                <div className="mb-3 flex items-center justify-between border-b border-slate-100 pb-2.5">
                  <div className="flex items-center gap-2">
                    <span className="flex h-7 w-7 items-center justify-center rounded-xl bg-navy-800 text-xs font-black text-white">
                      {cs.chair}
                    </span>
                    <h3 className="text-sm font-black text-navy-900">الكرسي رقم {cs.chair}</h3>
                  </div>
                  <span className="rounded-lg bg-slate-100 px-2.5 py-0.5 text-xs font-bold text-slate-600">
                    {cs.appointments.length} {cs.appointments.length === 1 ? "موعد" : "مواعيد"}
                  </span>
                </div>

                {cs.appointments.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-slate-200 p-6 text-center text-xs text-slate-400">
                    لا توجد مواعيد لهذا الكرسي اليوم.
                  </div>
                ) : (
                  <div className="space-y-3">
                    {cs.appointments.map((item) => (
                      <div
                        key={item.id}
                        className={`rounded-xl border p-3 transition-all ${
                          item.status === "cancelled" || item.status === "no_show"
                            ? "border-slate-200 bg-slate-50 opacity-60"
                            : "border-slate-200 bg-white hover:border-slate-300 shadow-2xs"
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="rounded-md bg-navy-900 px-2 py-0.5 text-[11px] font-black text-white">
                            {item.scheduledTime}
                          </span>
                          <span
                            className={`rounded-md border px-1.5 py-0.5 text-[10px] font-bold ${
                              STATUS_COLOR[item.status] ?? "bg-slate-100 text-slate-700"
                            }`}
                          >
                            {STATUS_LABEL[item.status] ?? item.status}
                          </span>
                        </div>

                        <a
                          href={`/patients/${item.patientId}`}
                          className="mt-2 block truncate text-xs font-black text-navy-900 hover:text-navy-700"
                        >
                          {item.patientName}
                        </a>
                        <div className="mt-1 flex flex-wrap gap-1"><LabReadinessChip item={item} /></div>
                        <LabReadinessReasons item={item} />

                        {item.appointmentType ? (
                          <div className="mt-1 flex flex-wrap items-center gap-1">
                            <span
                              className={`inline-block rounded-md border px-1.5 py-0.5 text-[10px] font-bold ${getAppointmentTypeBadge(
                                item.appointmentType,
                              )}`}
                            >
                              {getAppointmentTypeLabel(item.appointmentType)}
                            </span>
                            {item.doctorName ? (
                              <span className="inline-flex items-center gap-0.5 rounded-md border border-indigo-200 bg-indigo-50 px-1.5 py-0.5 text-[9px] font-extrabold text-indigo-700">
                                <span>👨‍⚕️</span>
                                <span>د. {item.doctorName}</span>
                              </span>
                            ) : null}
                          </div>
                        ) : item.doctorName ? (
                          <div className="mt-1">
                            <span className="inline-flex items-center gap-0.5 rounded-md border border-indigo-200 bg-indigo-50 px-1.5 py-0.5 text-[9px] font-extrabold text-indigo-700">
                              <span>👨‍⚕️</span>
                              <span>د. {item.doctorName}</span>
                            </span>
                          </div>
                        ) : null}

                        <p className="mt-1 text-[11px] text-slate-500">
                          ⏱ {item.durationMinutes} د
                          {item.patientPhone ? ` · 📞 ${item.patientPhone}` : ""}
                        </p>

                        <div className="mt-2.5 flex flex-wrap items-center gap-1.5 border-t border-slate-100 pt-2">
                          {item.status === "booked" && (
                            <button
                              type="button"
                              onClick={() => void handleDirectArrival(item)}
                              disabled={busy}
                              className="rounded-lg bg-emerald-600 px-2.5 py-1 text-[11px] font-bold text-white hover:bg-emerald-700 transition-colors"
                              title="تحويل المريض مباشرة للكرسي وبدء الزيارة"
                            >
                              🪑 إدخال
                            </button>
                          )}
                          <AppointmentReminder
                            item={item}
                            clinicTimeZone={clinicTimeZone}
                            busy={busy}
                            isCurrent={canActOnDay}
                            onConfirmed={(snapshot) => act(() => fetch(`/api/appointments/${item.id}`, {
                              method: "PATCH",
                              headers: { "Content-Type": "application/json" },
                              body: JSON.stringify({ action: "reminded", snapshot }),
                            }))}
                          />
                          <ConfirmationButton item={item} />
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </section>

      {/* نافذة حجز موعد منبثقة */}
      <QuickAppointmentModal
        isOpen={showAddModal}
        onClose={() => setShowAddModal(false)}
        onSuccess={() => {
          setShowAddModal(false);
          void load(date);
        }}
      />
      {arrivalPatient !== null ? (
        <ArrivalPanel patientId={arrivalPatient} onClose={() => setArrivalPatient(null)} />
      ) : null}
    </main>
  );
}

/** شارة جاهزية التركيبة — في القائمة وفي عرض الكراسي معًا (مكوّن واحد لا نسختان). */
function LabReadinessChip({ item }: { item: Appointment }) {
  if (!item.labReadiness?.length || !isActiveLabStatus(item.status)) return null;
  return hasPendingLabWork(item.labReadiness) ? (
    <span data-lab-readiness="pending" className="rounded-lg border border-amber-300 bg-amber-50 px-2 py-0.5 text-[10px] font-extrabold text-amber-800">
      🧪 التركيبة لم تصل
    </span>
  ) : (
    <span data-lab-readiness="ready" className="rounded-lg border border-emerald-300 bg-emerald-50 px-2 py-0.5 text-[10px] font-extrabold text-emerald-800">
      🧪 التركيبة جاهزة
    </span>
  );
}

/** أسباب الشارة سطرًا سطرًا — تُقرأ على الهاتف حيث لا تلميح بالمؤشر. */
function LabReadinessReasons({ item }: { item: Appointment }) {
  if (!item.labReadiness?.length || !isActiveLabStatus(item.status)) return null;
  return (
    <ul className="mt-1 space-y-0.5">
      {item.labReadiness.map((work) => (
        <li
          key={work.orderId}
          className={`text-[11px] font-bold ${work.level === "ready" ? "text-emerald-700" : "text-amber-800"}`}
        >
          {work.message}
        </li>
      ))}
    </ul>
  );
}

function ConfirmationButton({ item }: { item: Appointment }) {
  if (item.status !== "booked") return null;
  const number = toWhatsAppNumber(item.patientPhone);
  if (!number) return null;
  const text = bookingConfirmationText(item);
  const link = `https://wa.me/${number}?text=${encodeURIComponent(text)}`;
  return (
    <a
      href={link}
      target="_blank"
      rel="noopener noreferrer"
      className="rounded-xl border border-sky-300 bg-sky-50 px-2.5 py-1.5 text-xs font-bold text-sky-800 hover:bg-sky-100 transition-colors"
      title="إرسال رسالة تأكيد الحجز الفوري للمريض عبر واتساب"
    >
      📲 تأكيد
    </a>
  );
}
