"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  calledVisits,
  chairRows,
  daySummary,
  firstFreeChair,
  minutesSince,
  waitingRows,
  type Visit,
  type WaitLevel,
} from "@/lib/flow";
import { useChairCount, useClinicName, useNumberSetting, useSetting } from "@/components/SettingsProvider";
import { useSession } from "@/components/SessionProvider";
import { TomorrowCard } from "@/components/TomorrowCard";
import { isAdmin } from "@/lib/roles";
import { clinicDateString, sessionAfterWeeks } from "@/lib/schedule";
import { CLINIC_ZONE_FALLBACK } from "@/lib/clinicZone";
import { friendlyDate, friendlyTime, toWhatsAppNumber } from "@/lib/reminders";
import { expectedArrivals, lateText } from "@/lib/arrivals";
import { ArrivalPanel } from "@/components/ArrivalPanel";
import { OwnerRecordActionMenu } from "@/components/owner/OwnerRecordActionMenu";
import type { Appointment } from "@/lib/schedule";
import { confirmationText } from "@/lib/booking";
import { minutesText, shortMinutes } from "@/lib/report";
import { StatCard as Stat } from "@/components/PageHeader";
import { audioAlerts } from "@/lib/audio-alerts";
import { visitWorkspaceHref } from "@/lib/visit-suggestions";
import {
  NO_FILTER, STATUS_FILTER_LABEL, doctorsOfDay, filterAppointments, filterVisits, isFiltered, todayCounters,
  type StatusFilter, type TodayFilter,
} from "@/lib/today-board";
import { ReadinessChip } from "@/components/today/ReadinessChip";
import { sendGatedMove, useChairReadiness } from "@/components/today/useChairReadiness";
import { ReceptionHandoffs } from "@/components/today/ReceptionHandoffs";

/** ملفٌّ مرشَّح لِما تكتبه الاستقبال في حقل الوصول. */
interface PatientMatch {
  id: number;
  patientNumber: string;
  fullName: string;
  phone: string | null;
  medicalAlert: string | null;
}

/**
 * شاشة واحدة، عمدًا.
 *
 * النظام الأساسي يملك شاشة تشغيل يومي فيها ثمانية تبويبات، ولم يستخدمها المالك قط.
 * السبب المعلن: ميزات ناقصة وتضارب. فالرهان هنا معاكس تمامًا — شاشة واحدة تُتعلَّم في
 * دقيقة: اكتب اسمًا، اضغط «وصل»، ثم اضغط كرسيًا. لا قوائم ولا إعدادات ولا تدريب.
 */

/**
 * تاريخ اليوم بتوقيت العيادة لا بساعة الجهاز.
 *
 * كان يُقرأ من ساعة الجهاز بحجّة أن «الجهاز في العيادة». وهو افتراضٌ يسقط بلا
 * إنذار: هاتف الطبيب وهو مسافر، أو حاسوبٌ تُرك على UTC، أو جهازٌ نُصّب بلغةٍ
 * ومنطقةٍ افتراضيّتين. وحين يسقط لا يظهر خطأ — تظهر شاشةُ يومٍ آخر: مواعيد اليوم
 * فارغة والعيادة ممتلئة. وبقيّة الشاشات تحسب بتوقيت العيادة، فكان الجهاز الواحد
 * يعرض يومين مختلفين في شاشتين.
 */
function localToday(): string {
  return clinicDateString(new Date(), CLINIC_ZONE_FALLBACK);
}

/**
 * دورات المتابعة كما ينطقها الطبيب: «بعد أربعة أسابيع».
 *
 * النص مكتوب لكل خيار لا مُركَّب من رقم: العربية تثنّي — «أسبوعين» لا «2 أسابيع» —
 * وشاشة يستخدمها الطبيب أمام مريضه لا تكتب عربية مكسورة.
 */
const FOLLOW_UP_WEEKS: { weeks: number; label: string }[] = [
  { weeks: 2, label: "بعد أسبوعين" },
  { weeks: 3, label: "بعد ٣ أسابيع" },
  { weeks: 4, label: "بعد ٤ أسابيع" },
  { weeks: 6, label: "بعد ٦ أسابيع" },
];
const REFRESH_MS = 20_000;

const LEVEL_STYLES: Record<WaitLevel, string> = {
  calm: "border-slate-200 bg-white",
  warning: "border-amber-300 bg-amber-50",
  critical: "border-red-300 bg-red-50",
};
const LEVEL_BADGE: Record<WaitLevel, string> = {
  calm: "bg-slate-100 text-slate-600",
  warning: "bg-amber-200 text-amber-900",
  critical: "bg-red-500 text-white",
};

export default function FlowBoard() {
  const session = useSession();
  const admin = isAdmin(session?.role);
  const CHAIR_COUNT = useChairCount();
  const CLINIC_NAME = useClinicName();
  const clinicPhone = useSetting("clinic.phone");
  /* حدود التشغيل من الإعدادات لا من ثوابت الشيفرة — والافتراضيّ داخل الوحدات
     الخالصة يحفظ سلوك اليوم إن غاب المفتاح أو فسد. */
  const lateToleranceMinutes = useNumberSetting("ops.late_tolerance_minutes");
  const waitWarningMinutes = useNumberSetting("ops.wait_warning_minutes");
  const waitCriticalMinutes = useNumberSetting("ops.wait_critical_minutes");
  const [visits, setVisits] = useState<Visit[]>([]);
  const [now, setNow] = useState(() => new Date());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [busy, setBusy] = useState(false);
  /*
   * مرشّحو الملفّات لِما تكتبه الاستقبال.
   *
   * **العلّة التي يعالجها هذا**: مريضٌ مسجَّل يصل بلا رقم جوال كان يُنشأ له ملفٌ
   * ثانٍ عند التوقيع — فتذهب فاتورته ومخططه إلى ملفٍ غير ملفّه. ولا يطابق البرنامج
   * بالاسم من تلقاء نفسه: «محمد أحمد» اسمُ رجلين، ودمجُ ملفَّي شخصين أسوأ من تكرار
   * ملفٍّ واحد. فالاختيار للاستقبال، والبرنامج يعرض ولا يقرّر.
   */
  const [matches, setMatches] = useState<PatientMatch[]>([]);
  const [chosen, setChosen] = useState<PatientMatch | null>(null);
  // الزيارة التي انتهت للتو، معروضة لحجز جلستها القادمة والمريض ما زال واقفًا.
  const [justFinished, setJustFinished] = useState<Visit | null>(null);
  const [nextDate, setNextDate] = useState("");
  const [nextTime, setNextTime] = useState("10:00");
  const [nextDuration, setNextDuration] = useState(30);
  const [nextPhone, setNextPhone] = useState("");
  const [nextBooked, setNextBooked] = useState<{ link: string | null; whenText: string } | null>(null);
  /*
   * التنبيهات الصوتية للعيادة — نغمات مولّدة عبر Web Audio API بلا ملفات صوت.
   * تكتشف وصول مريض جديد أو تغيّر حالة بين دورتي التحديث، والتفعيل/الكتم
   * خيارٌ محفوظ في المتصفح يقرأه نظام التنبيه نفسه لا هذه الشاشة.
   */
  const [soundEnabled, setSoundEnabled] = useState(true);
  useEffect(() => {
    const saved = audioAlerts.isEnabled();
    if (!saved) setSoundEnabled(false);
  }, []);
  const prevVisitsRef = useRef<Visit[] | null>(null);
  const toggleSound = () => {
    const next = !soundEnabled;
    audioAlerts.setEnabled(next);
    setSoundEnabled(next);
    if (next) audioAlerts.playArrival();
  };
  // رسالة الاعتذار عن التأخير — تشغيلها بضغطة من هنا لا من شاشة الإعدادات،
  // لأن الموقف لحظي: تأخير اليوم لا يستحق رحلة إلى إعدادات المركز.
  const [delayNotice, setDelayNotice] = useState<boolean | null>(null);
  /*
   * مواعيد اليوم المحجوزة — مصدر فقرة «مُنتظَرون».
   *
   * `expectedFailed` ليست زينة: فشلُ التحميل لو كتب قائمةً فارغة لصار انقطاعُ
   * الشبكة يُقرأ «لا أحد ينتظر» — وهو أخطر ما تقوله هذه الفقرة، لأنه يُسكِت
   * الاستقبال عن متأخّرين موجودين فعلًا. فتبقى آخر قائمةٍ صحيحة معروضةً ويُقال
   * صراحةً إن التحديث تعثّر.
   */
  const [expected, setExpected] = useState<Appointment[]>([]);
  /* (P0-D) المريض الذي سُجّل وصوله للتو — تُفتح له لوحة الوصول. */
  const [arrivalPatient, setArrivalPatient] = useState<number | null>(null);
  /* (LIVE-2) مرشّحات الاستقبال: الطبيب والحالة والكرسي — على ما في اللوحة أصلًا. */
  const [filter, setFilter] = useState<TodayFilter>(NO_FILTER);
  const [doctorList, setDoctorList] = useState<{ id: number; name: string }[]>([]);
  const [expectedFailed, setExpectedFailed] = useState(false);
  /* (CHAIR-1) جاهزية الكرسي والرصيد عند الوصول — طلبٌ مستقلّ لا يمسّ `/api/visits` وشاشة الصالة. */
  const readiness = useChairReadiness(REFRESH_MS, session, visits);
  const reloadReadiness = readiness.reload;
  /* تحذير البوابة (لم تُقَرّ الجاهزية) — سطرٌ يظهر ويختفي، لا نافذة ولا نقرة. */
  const [notice, setNotice] = useState<string | null>(null);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 6000);
    return () => clearTimeout(timer);
  }, [notice]);
  const inFlight = useRef(false);

  const load = useCallback(async (showSpinner = false) => {
    if (showSpinner) setLoading(true);
    try {
      const response = await fetch("/api/visits", { cache: "no-store" });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload?.message ?? "تعذّر التحميل.");
      const nextVisits = payload as Visit[];
      // فحص التنبيهات الصوتية: وصول مريض جديد أو تغيّر حالة بين دورتي التحديث.
      if (prevVisitsRef.current !== null) {
        const prev = prevVisitsRef.current;
        const prevIds = new Set(prev.map((v) => v.id));
        const hasNewArrival = nextVisits.some((v) => !prevIds.has(v.id) && v.status === "waiting");
        if (hasNewArrival) {
          audioAlerts.playArrival();
        } else {
          const prevStatusMap = new Map(prev.map((v) => [v.id, v.status] as const));
          const hasStatusChange = nextVisits.some((v) => {
            const oldStatus = prevStatusMap.get(v.id);
            return oldStatus !== undefined && oldStatus !== v.status;
          });
          if (hasStatusChange) {
            audioAlerts.playStatusChange();
          }
        }
      }
      prevVisitsRef.current = nextVisits;
      setVisits(nextVisits);
      setError(null);
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : "تعذّر التحميل.");
    } finally {
      setLoading(false);
    }
  }, []);

  const loadExpected = useCallback(async () => {
    try {
      const response = await fetch(`/api/appointments?date=${localToday()}`, { cache: "no-store" });
      if (!response.ok) { setExpectedFailed(true); return; }
      const payload = await response.json();
      if (!Array.isArray(payload)) { setExpectedFailed(true); return; }
      setExpected(payload as Appointment[]);
      setExpectedFailed(false);
    } catch {
      setExpectedFailed(true);
    }
  }, []);

  useEffect(() => { void load(true); void loadExpected(); }, [load, loadExpected]);

  // (LIVE-2) أسماء الأطباء لمرشّح الطبيب — تُقرأ مرة؛ فشلها يُبقي المرشّح بالأرقام لا يعطّل اللوحة.
  useEffect(() => {
    void (async () => {
      try {
        const response = await fetch("/api/parties?kind=doctor", { cache: "no-store" });
        if (!response.ok) return;
        const payload = await response.json() as { id: number; name: string }[];
        if (Array.isArray(payload)) setDoctorList(payload.map((party) => ({ id: party.id, name: party.name })));
      } catch { /* المرشّح يعمل بالأرقام */ }
    })();
  }, []);

  // حالة رسالة الاعتذار تُقرأ مرة عند الفتح وتُحدَّث بضغطة الاستقبال نفسها —
  // لا تستحق استقصاءً دوريًا، فالخلاف الوحيد الممكن هو جهازان يضغطان في نفس
  // اللحظة، والأخير يرى القيمة الصحيحة في تحميله التالي.
  useEffect(() => {
    void (async () => {
      try {
        const response = await fetch("/api/display/notice", { cache: "no-store" });
        if (!response.ok) return;
        const payload = await response.json();
        setDelayNotice(Boolean(payload.on));
      } catch {
        // فشل القراءة لا يعطّل اللوحة: الزر يظهر بحالته الغامضة «—».
      }
    })();
  }, []);

  // الأرقام تتقدّم كل عشر ثوانٍ بلا طلب شبكة: مدة الانتظار حساب محلي، وإعادة تحميلها
  // من الخادم كل ثانية كانت ستُثقل الاتصال بلا فائدة. القائمة نفسها تُحدَّث كل عشرين ثانية.
  useEffect(() => {
    const tick = setInterval(() => setNow(new Date()), 10_000);
    const poll = setInterval(() => { void load(false); void loadExpected(); }, REFRESH_MS);
    return () => { clearInterval(tick); clearInterval(poll); };
  }, [load, loadExpected]);

  /* (LIVE-2) المرشّح يضيّق القوائم والعدّادات؛ أما إشغال الكراسي وتنبيه «كرسي فارغ ومريض
     ينتظر» فيبقيان على اليوم كله — حقيقة الصالة لا تتغيّر بما تختاره الشاشة. */
  const shown = useMemo(() => filterVisits(visits, filter), [visits, filter]);
  const shownExpected = useMemo(() => filterAppointments(expected, filter), [expected, filter]);
  const showSection = (status: StatusFilter) => filter.status === "all" || filter.status === status;
  const waiting = useMemo(
    () => waitingRows(shown, now, {
      warningMinutes: waitWarningMinutes, criticalMinutes: waitCriticalMinutes,
    }),
    [shown, now, waitWarningMinutes, waitCriticalMinutes],
  );
  const chairs = useMemo(
    () => chairRows(CHAIR_COUNT, visits, now).filter((row) => filter.chair === null || row.chair === filter.chair),
    [CHAIR_COUNT, visits, now, filter.chair],
  );
  const summary = useMemo(() => daySummary(CHAIR_COUNT, visits, now), [CHAIR_COUNT, visits, now]);
  const called = useMemo(() => calledVisits(shown), [shown]);
  const doneToday = useMemo(
    () => shown.filter((visit) => visit.status === "done")
      .sort((a, b) => (b.finishedAt ?? "").localeCompare(a.finishedAt ?? "")),
    [shown],
  );
  const dayDoctors = useMemo(() => doctorsOfDay(visits, expected, doctorList), [visits, expected, doctorList]);
  const freeChair = useMemo(() => firstFreeChair(CHAIR_COUNT, visits), [visits]);
  /* الساعة الآن HH:MM من نفس `now` الذي تتقدّم به بقية الأرقام — فلا ساعتان على شاشة. */
  const arrivals = useMemo(() => {
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: CLINIC_ZONE_FALLBACK,
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).formatToParts(now);
    const hh = parts.find((p) => p.type === "hour")?.value ?? "00";
    const mm = parts.find((p) => p.type === "minute")?.value ?? "00";
    return expectedArrivals(shownExpected, `${hh === "24" ? "00" : hh}:${mm}`, lateToleranceMinutes);
  }, [shownExpected, now, lateToleranceMinutes]);
  const lateCount = useMemo(() => arrivals.filter((row) => row.late).length, [arrivals]);
  const counters = useMemo(() => todayCounters(shown, shownExpected, lateCount), [shown, shownExpected, lateCount]);

  // كل إجراء يمرّ من هنا: قفل واحد يمنع الضغط المزدوج على جهاز، والخادم يمنع
  // التعارض بين جهازين. الاثنان لازمان — الاستقبال على الشاشة والطبيب على هاتفه.
  /* (LIVE-2) يعيد نجاح الإجراء: ما يلي الإجراء (مثل فتح حجز الجلسة القادمة بعد «أنهِ
     الجلوس») لا يقع حين رُفض الإجراء — كان يُفتح رغم 409 فيبدو الفشل نجاحًا. */
  const act = useCallback(async (run: () => Promise<Response>): Promise<boolean> => {
    if (inFlight.current) return false;
    inFlight.current = true;
    setBusy(true);
    try {
      const response = await run();
      const payload = await response.json().catch(() => null);
      if (!response.ok) setError(payload?.message ?? "تعذّر تنفيذ الإجراء.");
      else setError(null);
      if (response.ok && typeof payload?.warning === "string") setNotice(payload.warning);
      await load(false);
      void reloadReadiness();
      return response.ok;
    } catch {
      setError("تعذّر الاتصال بالخادم.");
      return false;
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }, [load, reloadReadiness]);

  /* «وصل» من فقرة المُنتظَرين: نفس المسار الذي تستعمله شاشة المواعيد — الحارس
     في جملة الـUPDATE نفسها، فضغطتان من جهازين لا تفتحان صفَّين. */
  const markArrived = useCallback(async (appointmentId: number, patientId: number | null) => {
    const ok = await act(() => fetch(`/api/appointments/${appointmentId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "arrive" }),
    }));
    await loadExpected();
    /* (P0-D) بعد الوصول: لوحة الوصول المالية للمريض العائد — معلومةٌ واقتراح، لا شرط للدخول. */
    if (ok && patientId) setArrivalPatient(patientId);
  }, [act, loadExpected]);

  /* (LIVE-2) «لم يحضر» و«إلغاء» من الصالة مباشرةً — عبر مسار المواعيد نفسه وحارسه (موعدٌ
     محجوز فقط؛ جهازان يضغطان معًا يرفض الخادم الثاني برسالة). النقل يبقى في شاشة المواعيد. */
  const closeAppointment = useCallback(async (appointmentId: number, patientName: string, kind: "no_show" | "cancel") => {
    let reason: string | null = null;
    if (kind === "cancel") {
      const typed = window.prompt(`سبب إلغاء موعد ${patientName} (اختياري):`, "");
      if (typed === null) return;
      reason = typed.trim() || null;
    } else if (!window.confirm(`تسجيل «لم يحضر» لموعد ${patientName}؟`)) {
      return;
    }
    await act(() => fetch(`/api/appointments/${appointmentId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: kind, reason }),
    }));
    await loadExpected();
  }, [act, loadExpected]);

  // البحث يتأخّر قليلًا عن الكتابة: استدعاءٌ عند كل حرف يُثقل الخادم بلا فائدة.
  useEffect(() => {
    if (chosen) return;
    const term = name.trim();
    if (term.length < 2) { setMatches([]); return; }
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const response = await fetch(`/api/patients?q=${encodeURIComponent(term)}`, { cache: "no-store" });
          if (!response.ok) return;
          const payload = await response.json();
          setMatches(Array.isArray(payload) ? (payload as PatientMatch[]).slice(0, 5) : []);
        } catch {
          // تعذّر البحث لا يمنع التسجيل — الاقتراح مساعدةٌ لا شرط.
        }
      })();
    }, 300);
    return () => clearTimeout(timer);
  }, [name, chosen]);

  const addPatient = useCallback(async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) return;
    const existingPatientId = chosen?.id ?? null;
    const ok = await act(() => fetch("/api/visits", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        patientName: trimmed,
        patientPhone: phone.trim(),
        patientId: existingPatientId,
      }),
    }));
    /* (P0-D) المراجع العائد بلا موعد يصل من هنا أيضًا — تُفتح له لوحة الوصول كما للموعد. */
    if (ok && existingPatientId) setArrivalPatient(existingPatientId);
    setName("");
    setPhone("");
    setChosen(null);
    setMatches([]);
  }, [act, name, phone, chosen]);

  /* (CHAIR-1) النداء والإدخال عبر بوابة الجاهزية — تحذيرٌ فقط ما لم يفعّل المالك المنع. */
  const call = useCallback((id: number, chair: number) => act(() => sendGatedMove(id, { action: "call", chair })), [act]);

  /* (CHAIR-1) «أقِرّ الجاهزية» — لا يغيّر حالة الزيارة ولا مكانها في الطابور. */
  const clearReadiness = useCallback((id: number) => act(() => fetch(`/api/visits/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "clear" }),
  })), [act]);

  /* حذف زيارة الانتظار المسجلة خطأً — المدير وحده؛ الخادم يرفض الموقّعة
   * والمفوترة بحكم الدستور (ما دخل التاريخ أو الدفاتر لا يُمحى). */
  const removeVisit = useCallback((visit: Visit) => {
    if (
      !window.confirm(
        `حذف زيارة «${visit.patientName}» من الطابور نهائيًا؟\nللسجل الخاطئ أو المكرر — يُسجَّل الحذف في التدقيق ولا تراجع بعده.`,
      )
    )
      return;
    void act(() =>
      fetch(`/api/visits/${visit.id}`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason: "حذف من لوحة الانتظار" }),
      }),
    );
  }, [act]);

  const unCall = useCallback((id: number) => act(() => fetch(`/api/visits/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "return" }),
  })), [act]);

  /**
   * إعادة النداء: المريض لم ينتبه — يُحدَّث ختمة النداء فيصدر الوميض والنغمة
   * والنطق من جديد على تلفاز الصالة، والكرسي يبقى محجوزًا له بدل أن يعود
   * إلى الانتظار فتضيع ترتيبته.
   */
  const callAgain = useCallback((id: number) => act(() => fetch(`/api/visits/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "call_again" }),
  })), [act]);

  /** تشغيل/إيقاف شريط الاعتذار على تلفاز الصالة — ضغطة واحدة، لأي طاقم. */
  const toggleDelayNotice = useCallback(async () => {
    if (delayNotice === null || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    const next = !delayNotice;
    try {
      const response = await fetch("/api/display/notice", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ on: next }),
      });
      if (response.ok) setDelayNotice(next);
    } catch {
      // فشل التبديل يترك القيمة كما هي — لا رسالة خطأ تُزعج الاستقبال لميزة تزيينية.
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }, [delayNotice]);

  const seat = useCallback((id: number, chair: number) => act(() => sendGatedMove(id, { action: "seat", chair })), [act]);

  /**
   * إنهاء الزيارة يفتح فورًا حجز الجلسة القادمة.
   *
   * هذه اللحظة — والمريض ما زال واقفًا أمام الاستقبال ومعه قراره — هي الفرق بين
   * مريض تقويم يعود بعد أربعة أسابيع ومريضٍ يختفي شهرين ثم يشكو أن العيادة لم تتابعه.
   * «سنتصل بك» ليست خطة: هي مكالمة لن تُجرى في يوم مزدحم.
   */
  const finish = useCallback(async (visit: Visit) => {
    const ok = await act(() => fetch(`/api/visits/${visit.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "finish" }),
    }));
    if (!ok) return;
    setNextBooked(null);
    setJustFinished(visit);
    setNextPhone(visit.patientPhone ?? "");
    // أربعة أسابيع هي دورة متابعة التقويم المعتادة، وهي الاختيار الأكثر تكرارًا.
    setNextDate(sessionAfterWeeks(localToday(), 4));
    setNextTime("10:00");
    setNextDuration(30);
  }, [act]);

  const bookNextSession = useCallback(async () => {
    if (!justFinished || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    try {
      const response = await fetch(`/api/visits/${justFinished.id}/next`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          date: nextDate, time: nextTime, durationMinutes: nextDuration, phone: nextPhone,
        }),
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok) {
        setError([payload?.message, payload?.suggestionMessage].filter(Boolean).join(" ") || "تعذّر الحجز.");
        if (typeof payload?.suggestion === "string") setNextTime(payload.suggestion);
        return;
      }
      const whenText = `${friendlyDate(nextDate)} الساعة ${friendlyTime(nextTime)}`;
      const number = toWhatsAppNumber(payload?.phone ?? nextPhone);
      const text = confirmationText({
        patientName: justFinished.patientName,
        whenText,
        clinicName: CLINIC_NAME,
        clinicPhone,
      });
      setNextBooked({ whenText, link: number ? `https://wa.me/${number}?text=${encodeURIComponent(text)}` : null });
      setJustFinished(null);
      setError(null);
    } catch {
      setError("تعذّر الاتصال بالخادم.");
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }, [justFinished, nextDate, nextTime, nextDuration, nextPhone, CLINIC_NAME, clinicPhone]);

  return (
    <main className="mx-auto max-w-5xl p-4 pb-[calc(7rem+env(safe-area-inset-bottom))] lg:pb-12">
      {/*
        العنوان سطرًا والروابط سطرًا تحته.
        كانت الروابط بجانب العنوان، فلمّا صارت أربعة انكسر اسم المركز إلى أربعة أسطر
        على شاشة الهاتف — والاستقبال تعمل على الهاتف. كل رابط يُضاف لاحقًا يقع في
        السطر السفلي ولا يزاحم العنوان.
      */}
      <header className="mb-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h1 className="text-xl font-extrabold leading-tight">اليوم</h1>
            <p className="text-xs text-slate-500">من ينتظر، ومنذ متى، وهل الكرسي فارغ</p>
          </div>
          <button
            type="button"
            onClick={toggleSound}
            title={soundEnabled ? "التنبيهات الصوتية مفعلة (انقر لكتم الصوت)" : "التنبيهات الصوتية مكتومة (انقر للتفعيل)"}
            aria-label={soundEnabled ? "كتم التنبيهات الصوتية" : "تفعيل التنبيهات الصوتية"}
            className={`flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-bold transition-colors ${
              soundEnabled
                ? "border-emerald-200 bg-emerald-50 text-emerald-800"
                : "border-slate-200 bg-slate-100 text-slate-500"
            }`}
          >
            <span>{soundEnabled ? "🔊 صوت التنبيه: مفعّل" : "🔇 صوت التنبيه: مكتوم"}</span>
          </button>
        </div>
        {/**
          * أدوات الصالة في سطر واحد: التلفاز يُفتح من هنا على الجهاز الموصول
          * بالتلفزيون، وشريط الاعتذار يُشغّل بضغطة حين يتأخر اليوم — لا شاشة
          * إعدادات ولا استأذان.
          */}
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <a
            href="/display"
            target="_blank"
            rel="noopener"
            className="rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-bold text-navy-800"
          >
            شاشة الصالة ↗
          </a>
          <button
            onClick={toggleDelayNotice}
            disabled={busy || delayNotice === null}
            className={`rounded-xl border px-3 py-1.5 text-xs font-bold disabled:opacity-40 ${
              delayNotice
                ? "border-amber-300 bg-amber-100 text-amber-900"
                : "border-slate-200 bg-white text-slate-600"
            }`}
          >
            {delayNotice === null ? "رسالة الاعتذار —" : delayNotice ? "رسالة الاعتذار معروضة ✓ — إيقاف" : "رسالة الاعتذار — تشغيل"}
          </button>
        </div>
      </header>

      <ReceptionHandoffs>

      <section className="mb-4 grid grid-cols-3 gap-2" aria-label="ملخص اليوم">
        <Stat label="ينتظرون الآن" value={summary.waiting} tone={summary.waiting > 0 ? "warn" : "calm"} />
        <Stat
          label="أطول انتظار"
          value={shortMinutes(summary.longestWaitMinutes)}
          tone={summary.longestWaitMinutes >= 30 ? "bad" : summary.longestWaitMinutes >= 15 ? "warn" : "calm"}
        />
        <Stat label="كراسٍ فارغة" value={summary.freeChairs} tone={summary.freeChairs > 0 && summary.waiting > 0 ? "bad" : "calm"} />
      </section>

      {/* (LIVE-2) مرشّحات الاستقبال وعدّادات اليوم — حالة الزيارة وحالة الموعد كلٌّ من مصدره. */}
      <section className="mb-4 rounded-2xl border border-slate-200 bg-white p-3" aria-label="مرشّحات اليوم">
        <div className="flex flex-wrap items-center gap-2">
          <select
            aria-label="الطبيب"
            value={filter.doctor === null ? "" : String(filter.doctor)}
            onChange={(event) => {
              const value = event.target.value;
              setFilter((current) => ({ ...current, doctor: value === "" ? null : value === "none" ? "none" : Number(value) }));
            }}
            className="min-w-0 max-w-full rounded-xl border border-slate-200 bg-white px-2 py-1.5 text-xs font-bold text-slate-700"
          >
            <option value="">كل الأطباء</option>
            {dayDoctors.map((doctor) => <option key={doctor.id} value={doctor.id}>{doctor.name}</option>)}
            <option value="none">بلا طبيب محدد</option>
          </select>
          <select
            aria-label="الكرسي"
            value={filter.chair === null ? "" : String(filter.chair)}
            onChange={(event) => setFilter((current) => ({ ...current, chair: event.target.value ? Number(event.target.value) : null }))}
            className="rounded-xl border border-slate-200 bg-white px-2 py-1.5 text-xs font-bold text-slate-700"
          >
            <option value="">كل الكراسي</option>
            {Array.from({ length: CHAIR_COUNT }, (_, index) => index + 1).map((chair) => (
              <option key={chair} value={chair}>كرسي {chair}</option>
            ))}
          </select>
          <div className="flex flex-wrap gap-1" role="group" aria-label="الحالة">
            {(Object.keys(STATUS_FILTER_LABEL) as StatusFilter[]).map((status) => (
              <button
                key={status}
                type="button"
                aria-pressed={filter.status === status}
                onClick={() => setFilter((current) => ({ ...current, status }))}
                className={`rounded-lg px-2.5 py-1 text-xs font-bold ${
                  filter.status === status ? "bg-navy-800 text-white" : "border border-slate-200 bg-white text-slate-600"
                }`}
              >
                {STATUS_FILTER_LABEL[status]}
              </button>
            ))}
          </div>
          {isFiltered(filter) ? (
            <button type="button" onClick={() => setFilter(NO_FILTER)}
              className="mr-auto rounded-lg border border-slate-200 px-2.5 py-1 text-xs font-bold text-slate-500">
              إلغاء التصفية
            </button>
          ) : null}
        </div>
        <dl className="mt-3 grid grid-cols-4 gap-1.5 text-center sm:grid-cols-8" aria-label="عدّادات اليوم">
          {([
            ["ينتظر", counters.waiting, "visit"],
            ["نُودي", counters.called, "visit"],
            ["على الكرسي", counters.inChair, "visit"],
            ["أُنجز", counters.done, "visit"],
            ["مواعيد متبقية", counters.expected, "appointment"],
            ["متأخرون", counters.late, "appointment"],
            ["لم يحضر", counters.noShow, "appointment"],
            ["ملغاة", counters.cancelled, "appointment"],
          ] as const).map(([label, value, source]) => (
            <div key={label} className={`rounded-xl px-1 py-1.5 ${source === "visit" ? "bg-slate-50" : "bg-sky-50"}`}
              title={source === "visit" ? "من زيارات اليوم" : "من مواعيد اليوم"}>
              <dt className="text-[10px] font-bold text-slate-500">{label}</dt>
              <dd className="text-base font-extrabold text-navy-900">{value}</dd>
            </div>
          ))}
        </dl>
      </section>

      {summary.freeChairs > 0 && summary.waiting > 0 ? (
        <p className="mb-4 rounded-xl border border-red-300 bg-red-50 px-4 py-3 text-sm font-bold text-red-700">
          كرسي فارغ ومريض ينتظر. أدخِل التالي الآن.
        </p>
      ) : null}

      {/*
        * مُنتظَرو اليوم — من حجز ولم يصل.
        *
        * تُعرض الفقرة حتى وهي فارغة: اختفاؤها عند الفراغ يجعل «لا مواعيد اليوم»
        * و«تعذّر التحميل» شيئًا واحدًا على الشاشة، وهما نقيضان في العمل.
        */}
      <TomorrowCard />

      <section className="mb-5 rounded-2xl border border-slate-200 bg-white p-4" aria-label="مُنتظَرو اليوم" hidden={filter.status !== "all"}>
        <div className="mb-3 flex items-center justify-between gap-2">
          <h2 className="text-sm font-bold">
            مُنتظَرون ({arrivals.length})
            {lateCount > 0 ? (
              <span className="mr-2 rounded-full bg-red-500 px-2 py-0.5 text-xs font-bold text-white">
                {lateCount} متأخّر
              </span>
            ) : null}
          </h2>
          {expectedFailed ? (
            <span className="text-xs font-bold text-amber-700">تعذّر تحديث المواعيد — القائمة قد تكون قديمة</span>
          ) : null}
        </div>
        {arrivals.length === 0 ? (
          <p className="text-sm text-slate-500">لا مواعيد محجوزة متبقّية اليوم.</p>
        ) : (
          <ul className="flex flex-col gap-2">
            {arrivals.map((row) => (
              <li
                key={row.id}
                className={`flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3 py-2 ${
                  row.late ? "border-red-300 bg-red-50" : "border-slate-200 bg-white"
                }`}
              >
                <div className="min-w-0">
                  <p className="truncate text-sm font-bold">{row.patientName}</p>
                  <p className="text-xs text-slate-600">
                    {row.scheduledTime}
                    {row.doctorName ? ` · ${row.doctorName}` : ""}
                    {row.late ? ` · ${lateText(row.lateMinutes)}` : ""}
                  </p>
                  {row.labPending ? (
                    <p data-lab-readiness="pending" className="text-xs font-bold text-amber-800">
                      🧪 عمل المختبر لم يصل — راجع قبل إجلاسه
                    </p>
                  ) : null}
                </div>
                <div className="flex items-center gap-2">
                  {row.patientPhone ? (
                    <a
                      href={`tel:${row.patientPhone}`}
                      className="rounded-lg border border-slate-300 px-3 py-2 text-xs font-bold text-slate-700"
                    >
                      اتصال
                    </a>
                  ) : null}
                  <button
                    type="button"
                    onClick={() => { void markArrived(row.id, row.patientId ?? null); }}
                    disabled={busy}
                    className="rounded-lg bg-brand-blue px-4 py-2 text-xs font-bold text-white disabled:opacity-50"
                  >
                    وصل
                  </button>
                  <button
                    type="button"
                    onClick={() => { void closeAppointment(row.id, row.patientName, "no_show"); }}
                    disabled={busy}
                    className="rounded-lg border border-slate-300 bg-white px-2.5 py-2 text-xs font-bold text-slate-600 disabled:opacity-50"
                  >
                    لم يحضر
                  </button>
                  <button
                    type="button"
                    onClick={() => { void closeAppointment(row.id, row.patientName, "cancel"); }}
                    disabled={busy}
                    className="rounded-lg border border-slate-300 bg-white px-2.5 py-2 text-xs font-bold text-slate-600 disabled:opacity-50"
                  >
                    إلغاء
                  </button>
                  <a
                    href={`/appointments?date=${localToday()}`}
                    className="rounded-lg border border-slate-300 bg-white px-2.5 py-2 text-xs font-bold text-slate-600"
                    title="نقل الموعد من شاشة المواعيد — بفحص السعة والتعارض نفسه"
                  >
                    نقل
                  </a>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <form onSubmit={addPatient} className="mb-6 scroll-mb-28 rounded-2xl border border-slate-200 bg-white p-4">
        <h2 className="mb-3 text-sm font-bold">وصل مريض</h2>
        <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
          <input
            value={name}
            onChange={(event) => { setName(event.target.value); setChosen(null); }}
            placeholder="اسم المريض"
            aria-label="اسم المريض"
            autoComplete="off"
            className="min-h-11 w-full min-w-0 sm:min-w-[180px] sm:flex-1 rounded-xl border border-slate-200 px-3 py-2 text-sm outline-none focus:border-brand-blue"
          />
          <div className="flex gap-2 sm:contents">
            <input
              value={phone}
              onChange={(event) => setPhone(event.target.value)}
              placeholder="الهاتف (اختياري)"
              aria-label="هاتف المريض"
              inputMode="tel"
              className="min-h-11 min-w-0 flex-1 sm:w-40 sm:flex-none rounded-xl border border-slate-200 px-3 py-2 text-sm outline-none focus:border-brand-blue"
            />
            <button
              type="submit"
              disabled={busy || !name.trim()}
              className="min-h-11 shrink-0 rounded-xl bg-brand-orange px-5 py-2 text-sm font-bold text-white disabled:opacity-50"
            >
              وصل
            </button>
          </div>
        </div>

        {chosen ? (
          <p className="mt-2 flex flex-wrap items-center gap-2 rounded-xl bg-emerald-50 px-3 py-2 text-xs font-bold text-emerald-800">
            <span>مربوط بملف {chosen.patientNumber}</span>
            {chosen.medicalAlert ? (
              <span className="rounded-lg bg-red-100 px-2 py-0.5 text-red-800">
                تنبيه طبي: {chosen.medicalAlert}
              </span>
            ) : null}
            <button type="button" onClick={() => setChosen(null)}
              className="mr-auto rounded-lg border border-emerald-300 bg-white px-2 py-0.5 font-bold text-emerald-700">
              فكّ الربط
            </button>
          </p>
        ) : matches.length > 0 ? (
          <div className="mt-2 rounded-xl border border-slate-200 bg-slate-50 p-2">
            <p className="mb-1 text-[11px] font-bold text-slate-500">
              ملفّات مطابقة — اختر ملفّه إن كان مسجّلًا، فلا يُنشأ له ملفٌ ثانٍ:
            </p>
            <ul className="flex flex-wrap gap-1.5">
              {matches.map((match) => (
                <li key={match.id}>
                  <button type="button"
                    onClick={() => {
                      setChosen(match);
                      setName(match.fullName);
                      if (match.phone) setPhone(match.phone);
                      setMatches([]);
                    }}
                    className="rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs font-bold text-navy-800">
                    {match.fullName}
                    <span className="mr-1.5 font-normal text-slate-500">
                      {match.patientNumber}{match.phone ? ` · ${match.phone}` : ""}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </form>

      {notice ? (
        <p role="status" className="mb-2 rounded-xl border border-amber-200 bg-amber-50 px-4 py-2 text-xs font-bold text-amber-900">{notice}</p>
      ) : null}
      {error ? (
        <p role="alert" className="mb-4 rounded-xl border border-red-200 bg-red-50 px-4 py-2 text-sm text-red-700">{error}</p>
      ) : null}

      {/*
        الجلسة القادمة — تُفتح لحظة الانتهاء لا في شاشة أخرى.
        مريض التقويم يحتاج زيارة كل ثلاثة أو أربعة أسابيع، وتأجيل الحجز إلى «سنتصل بك»
        يعني اختفاءه شهرين ثم شكواه أن العيادة لا تتابع. النافذة الوحيدة التي يُحجز
        فيها فعلًا هي وهو واقف أمام الاستقبال.
      */}
      {justFinished ? (
        <section className="mb-5 rounded-2xl border-2 border-brand-blue bg-white p-4" aria-label="الجلسة القادمة">
          <h2 className="text-sm font-bold">الجلسة القادمة لـ {justFinished.patientName}</h2>
          <div className="mt-3 flex flex-wrap gap-1.5">
            {FOLLOW_UP_WEEKS.map((option) => {
              const candidate = sessionAfterWeeks(localToday(), option.weeks);
              return (
                <button
                  key={option.weeks}
                  onClick={() => setNextDate(candidate)}
                  className={`rounded-xl border px-3 py-2 text-xs font-bold ${
                    nextDate === candidate
                      ? "border-brand-blue bg-brand-blue text-white"
                      : "border-slate-200 bg-white text-slate-600"
                  }`}
                >
                  {option.label}
                </button>
              );
            })}
          </div>
          <div className="mt-3 flex flex-wrap gap-2">
            <label className="min-w-[9rem] flex-1">
              <span className="mb-1 block text-[11px] font-bold text-slate-500">اليوم</span>
              <input
                type="date"
                value={nextDate}
                onChange={(event) => setNextDate(event.target.value)}
                className="w-full rounded-xl border border-slate-200 px-3 py-2 text-sm"
              />
            </label>
            <label className="w-28">
              <span className="mb-1 block text-[11px] font-bold text-slate-500">الساعة</span>
              <input
                type="time"
                value={nextTime}
                onChange={(event) => setNextTime(event.target.value)}
                className="w-full rounded-xl border border-slate-200 px-3 py-2 text-sm"
              />
            </label>
            <label className="w-24">
              <span className="mb-1 block text-[11px] font-bold text-slate-500">دقيقة</span>
              <input
                type="number"
                min={5}
                max={480}
                step={5}
                value={nextDuration}
                onChange={(event) => setNextDuration(Number(event.target.value))}
                className="w-full rounded-xl border border-slate-200 px-3 py-2 text-sm"
              />
            </label>
          </div>
          {!justFinished.patientPhone ? (
            <label className="mt-2 block">
              <span className="mb-1 block text-[11px] font-bold text-slate-500">
                رقم الجوال — بلا رقم لا يمكن تذكيره بالموعد
              </span>
              <input
                value={nextPhone}
                onChange={(event) => setNextPhone(event.target.value)}
                inputMode="tel"
                dir="ltr"
                placeholder="7XXXXXXXX"
                className="w-full rounded-xl border border-slate-200 px-3 py-2 text-sm"
              />
            </label>
          ) : null}
          <div className="mt-3 flex gap-2">
            <button
              onClick={bookNextSession}
              disabled={busy || !nextDate}
              className="flex-1 rounded-xl bg-brand-orange py-2.5 text-sm font-extrabold text-white disabled:opacity-50"
            >
              احجز الجلسة القادمة
            </button>
            <button
              onClick={() => setJustFinished(null)}
              disabled={busy}
              className="rounded-xl border border-slate-300 bg-white px-4 py-2.5 text-sm font-bold text-slate-600"
            >
              ليس الآن
            </button>
          </div>
        </section>
      ) : null}

      {nextBooked ? (
        <div className="mb-5 rounded-2xl border border-emerald-300 bg-emerald-50 p-4">
          <p className="text-sm font-bold text-emerald-800">حُجزت الجلسة: {nextBooked.whenText}</p>
          {nextBooked.link ? (
            <a
              href={nextBooked.link}
              target="_blank"
              rel="noopener"
              className="mt-2 inline-block rounded-xl bg-emerald-600 px-4 py-2 text-sm font-bold text-white"
            >
              فتح مسودة الموعد بواتساب
            </a>
          ) : (
            <p className="mt-1 text-sm text-emerald-700">لا يوجد رقم صالح — ذكّره هاتفيًا.</p>
          )}
        </div>
      ) : null}

      <section className="mb-5" aria-label="الكراسي" hidden={!showSection("in_chair")}>
        <h2 className="mb-2 text-sm font-bold">الكراسي</h2>
        <div className="grid gap-2 sm:grid-cols-2">
          {chairs.map((chair) => (
            <div key={chair.chair} className={`rounded-2xl border p-4 ${chair.occupant ? "border-brand-blue bg-white" : "border-dashed border-slate-300 bg-slate-50"}`}>
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold text-slate-500">كرسي {chair.chair}</span>
                {chair.occupant ? (
                  <span className="rounded-full bg-brand-blue px-2 py-0.5 text-[11px] font-bold text-white">{shortMinutes(chair.busyMinutes)}</span>
                ) : chair.calledFor ? (
                  <span className="text-[11px] font-bold text-brand-orange">محجوز بالنداء</span>
                ) : (
                  <span className="text-[11px] font-bold text-emerald-600">فارغ</span>
                )}
              </div>
              {chair.occupant ? (
                <>
                  {chair.occupant.patientId ? (
                    <a href={`/patients/${chair.occupant.patientId}`} className="mt-1 block truncate text-base font-extrabold underline decoration-slate-300 underline-offset-4">
                      {chair.occupant.patientName}
                    </a>
                  ) : (
                    <p className="mt-1 truncate text-base font-extrabold">{chair.occupant.patientName}</p>
                  )}
                  {/*
                    زرّان لا واحد: «انتهى» ينهي التشغيل، و«وثّق وأغلق» يفتح التوثيق
                    السريري الذي يولّد الفاتورة. وفصلهما مقصود — الاستقبال تُنهي
                    الجلوس على الكرسي، والطبيب يوثّق ويوقّع. ودمجهما في زرّ واحد
                    يعني إمّا أن توقّع الاستقبال على تشخيص، أو أن يبقى الكرسي مشغولًا
                    حتى يفرغ الطبيب للكتابة.
                  */}
                  <div className="mt-3 flex gap-1.5">
                    {/* (VISIT-1) مريضٌ بملف ⇒ «زيارة اليوم» في ملفه: آخر زيارة، والتوثيق بتسلسله،
                        ثم بعد التوقيع التحصيل وحجز الجلسة القادمة — لا نموذجٌ معزول يعود للوحة.
                        زيارة المشي غير المربوطة تبقى على شاشة الزيارة (منها يُربط الملف). */}
                    <a
                      href={visitWorkspaceHref(chair.occupant)}
                      className="flex-1 rounded-xl bg-navy-900 py-2 text-center text-sm font-bold text-white"
                    >
                      وثّق وأغلق
                    </a>
                    <button
                      onClick={() => finish(chair.occupant!)}
                      disabled={busy}
                      title="يُنهي الجلوس ويحرّر الكرسي فقط — التوثيق والتوقيع والفاتورة من «وثّق وأغلق»"
                      className="rounded-xl border border-slate-200 px-4 py-2 text-sm font-bold disabled:opacity-50"
                    >
                      أنهِ الجلوس
                    </button>
                  </div>
                </>
              ) : chair.calledFor ? (
                <p className="mt-1 truncate text-sm font-bold text-brand-orange">
                  نُودي على {chair.calledFor.patientName} — في الطريق
                </p>
              ) : (
                <p className="mt-1 text-sm text-slate-400">لا أحد على هذا الكرسي</p>
              )}
            </div>
          ))}
        </div>
      </section>

      {/*
        من نُودي عليه ولم يجلس بعد.
        قسم مستقل عمدًا: هؤلاء ليسوا منتظرين — الشاشة نادت أسماءهم والصالة سمعت — ولا
        هم على الكراسي. تركهم في قائمة الانتظار كان يعني نداءً ثانيًا على من هو في الطريق.
      */}
      {called.length > 0 && showSection("called") ? (
        <section className="mb-5" aria-label="نُودي عليهم">
          <h2 className="mb-2 text-sm font-bold">نُودي عليهم ({called.length})</h2>
          <ul className="space-y-2">
            {called.map((visit) => {
              const sinceCall = minutesSince(visit.calledAt, now);
              return (
                <li key={visit.id} className="rounded-2xl border border-brand-orange bg-orange-50 p-3">
                  <div className="flex flex-wrap items-center gap-3">
                    <span className="rounded-full bg-brand-orange px-2.5 py-1 text-xs font-extrabold text-white">
                      كرسي {visit.chair}
                    </span>
                    <div className="min-w-[9rem] flex-1">
                      <p className="truncate text-base font-extrabold">{visit.patientName}</p>
                      <p className="text-xs text-slate-500">
                        {sinceCall === 0 ? "نُودي الآن" : `مضى على النداء ${minutesText(sinceCall)}`}
                      </p>
                      <ReadinessChip item={readiness.byVisit.get(visit.id)} visit={visit}
                        state={readiness.state} canClear={readiness.canClear} busy={busy}
                        onClear={clearReadiness} onRetry={reloadReadiness} />
                    </div>
                    <div className="flex shrink-0 gap-1.5">
                      <button
                        onClick={() => seat(visit.id, visit.chair ?? 0)}
                        disabled={busy || !visit.chair}
                        className="rounded-xl bg-navy-800 px-4 py-2 text-xs font-bold text-white disabled:opacity-30"
                      >
                        دخل الكرسي
                      </button>
                      <button
                        onClick={() => callAgain(visit.id)}
                        disabled={busy}
                        className="rounded-xl border border-brand-orange bg-white px-3 py-2 text-xs font-bold text-brand-orange disabled:opacity-30"
                      >
                        إعادة النداء
                      </button>
                      <button
                        onClick={() => unCall(visit.id)}
                        disabled={busy}
                        className="rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs font-bold text-slate-600 disabled:opacity-30"
                      >
                        لم يستجب
                      </button>
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}

      <section aria-label="قائمة الانتظار" hidden={!showSection("waiting")}>
        <h2 className="mb-2 text-sm font-bold">قائمة الانتظار ({waiting.length})</h2>
        {loading ? (
          <p className="rounded-2xl border border-slate-200 bg-white p-6 text-center text-sm text-slate-400">جارٍ التحميل…</p>
        ) : waiting.length === 0 ? (
          <p className="rounded-2xl border border-slate-200 bg-white p-6 text-center text-sm text-slate-400">
            لا أحد ينتظر الآن.
          </p>
        ) : (
          <ul className="space-y-2">
            {waiting.map((row) => (
              <li key={row.visit.id} className={`rounded-2xl border p-3 ${LEVEL_STYLES[row.level]}`}>
                {/* يلتف على الهاتف: أزرار النداء بجانب الاسم كانت تقصّ «محمد أحمد الشرعبي»
                    إلى «محمد أح…»، والاستقبال تنادي على اسم لا تراه كاملًا. */}
                <div className="flex flex-wrap items-center gap-3">
                  <span className={`rounded-full px-2.5 py-1 text-xs font-extrabold ${LEVEL_BADGE[row.level]}`}>
                    {shortMinutes(row.waitedMinutes)}
                  </span>
                  <div className="min-w-[9rem] flex-1">
                    {/* الاسم رابط إلى الملف حين يكون للمريض سجل: الاستقبال تحتاج
                        ملاحظته وتاريخه وهو أمامها، لا بعد أن يدخل الكرسي. */}
                    {row.visit.patientId ? (
                      <a href={`/patients/${row.visit.patientId}`} className="block truncate text-base font-extrabold underline decoration-slate-300 underline-offset-4">
                        {row.visit.patientName}
                      </a>
                    ) : (
                      <p className="truncate text-base font-extrabold">{row.visit.patientName}</p>
                    )}
                    {row.visit.patientPhone ? (
                      <p className="text-xs text-slate-500" dir="ltr">{row.visit.patientPhone}</p>
                    ) : null}
                    <ReadinessChip item={readiness.byVisit.get(row.visit.id)} visit={row.visit}
                      state={readiness.state} canClear={readiness.canClear} busy={busy}
                      onClear={clearReadiness} onRetry={reloadReadiness} />
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {chairs.map((chair) => (
                      <button
                        key={chair.chair}
                        onClick={() => call(row.visit.id, chair.chair)}
                        disabled={busy || Boolean(chair.occupant) || Boolean(chair.calledFor)}
                        className="rounded-xl bg-brand-orange px-3 py-2 text-xs font-bold text-white disabled:opacity-30"
                      >
                        نادِ · كرسي {chair.chair}
                      </button>
                    ))}
                    {admin ? (
                      <button
                        onClick={() => removeVisit(row.visit)}
                        disabled={busy}
                        className="rounded-xl border border-slate-200 bg-white px-2.5 py-2 text-[11px] font-bold text-slate-500 hover:border-red-200 hover:bg-red-50 hover:text-red-700 disabled:opacity-40"
                        title="حذف زيارة مسجلة خطأً — للمدير؛ يُسجَّل في التدقيق"
                      >
                        🗑
                      </button>
                    ) : null}
                    <OwnerRecordActionMenu
                      entityKind="visit"
                      entityId={row.visit.id}
                      entityLabel={`${row.visit.patientName} (زيارة #${row.visit.id})`}
                      onCompleted={() => void load()}
                      onTriggerAlternative={() => removeVisit(row.visit)}
                    />
                  </div>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      {/* (LIVE-2) من أُنهي جلوسه اليوم — ومنه يُفتح التوثيق والتوقيع إن لم يُوثَّق بعد. */}
      {filter.status === "done" ? (
        <section className="mt-5" aria-label="أُنجز اليوم">
          <h2 className="mb-2 text-sm font-bold">أُنجز اليوم ({doneToday.length})</h2>
          {doneToday.length === 0 ? (
            <p className="rounded-2xl border border-slate-200 bg-white p-6 text-center text-sm text-slate-400">لا زيارات منتهية بعد.</p>
          ) : (
            <ul className="space-y-2">
              {doneToday.map((visit) => (
                <li key={visit.id} className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-slate-200 bg-white p-3">
                  <span className="min-w-0 truncate text-sm font-bold">
                    {visit.patientName}
                    {visit.chair ? <span className="mr-2 text-xs font-normal text-slate-500">كرسي {visit.chair}</span> : null}
                  </span>
                  {/* (VISIT-2) بملفٍّ ⇒ «زيارة اليوم» في ملفه (التوثيق والإنهاء والشبّاك)، وبلا ملف ⇒ شاشة الزيارة. */}
                  <a href={visitWorkspaceHref(visit)} className="rounded-xl bg-navy-900 px-3 py-1.5 text-xs font-bold text-white">
                    التوثيق والإنهاء
                  </a>
                </li>
              ))}
            </ul>
          )}
        </section>
      ) : null}

      <p className="mt-6 text-center text-[11px] text-slate-400">
        {freeChair ? `الكرسي ${freeChair} جاهز` : "الكرسيان مشغولان"} · أُنجز اليوم: {summary.done}
      </p>
      </ReceptionHandoffs>
      {arrivalPatient !== null ? (
        <ArrivalPanel patientId={arrivalPatient} onClose={() => { setArrivalPatient(null); void load(false); }} />
      ) : null}
    </main>
  );
}
