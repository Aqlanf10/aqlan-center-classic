"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { GENDER_LABEL, ageText, type Gender } from "@/lib/patient";
import { PATIENT_LIST_FILTERS, PATIENT_LIST_SORTS, type PatientListFilter, type PatientListSort } from "@/lib/patient-browse";
import { formatMoney, type Currency } from "@/lib/money";
import { MATCH_LABEL, type DuplicateMatch } from "@/lib/duplicates";
import { EMPTY_PREVIOUS_BALANCE, PreviousBalanceFields, previousBalancePayload } from "@/components/PreviousBalanceFields";
import { PatientFlagChips } from "@/components/PatientContactPanel";
import { useSetting } from "@/components/SettingsProvider";
import { parseFlagList } from "@/lib/patient-identity";
import { FamilyLinkSuggestion, linkNewPatientToFamily, type FamilyLinkChoice } from "@/components/FamilyLinkSuggestion";
import { createPatientDuplicateWarningGuard, PATIENT_CREATE_RECHECK, PATIENT_CREATE_UNCERTAIN, type PatientCreateAttempt } from "@/lib/patient-create-warning";
import { useSession } from "@/components/SessionProvider";
import { OwnerRecordActionMenu } from "@/components/owner/OwnerRecordActionMenu";

/**
 * المرضى: بحث، وتصفّح، وإنشاء.
 *
 * الاستقبال تصل إلى هذه الشاشة من سؤالين: «ابحث لي عن فلان» و«سجّل مريضًا جديدًا».
 * فهما الشيئان الظاهران، والباقي — التصفّح والترقيم — يخدم الحالة الثالثة: أن تكون
 * تبحث عن اسم لا تتذكّر هجاءه.
 */

interface PatientSummary {
  id: number;
  patientNumber: string;
  fullName: string;
  phone: string | null;
  medicalAlert: string | null;
  /** الملخص التشغيلي (الهوية الموحّدة): وجود تنبيه طبي دون نصه. */
  hasMedicalAlert?: boolean;
  /** (PAT-1) في التصفّح فقط — البحث يعيد الأساسيات. */
  age?: number | null;
  lastVisitAt?: string | null;
  nextAppointment?: { date: string; time: string } | null;
  activeOrtho?: boolean;
  balances?: { currency: Currency; dueMinor: number }[];
  /** (PAT-3) أعلامه وصورته. */
  flags?: string[];
  photoDocumentId?: number | null;
}

interface PageResult { rows: PatientSummary[]; total: number; page: number; pageSize: number; projection?: Projection }

/** جلسة الهوية الموحّدة: مجموعات الأعمدة التي يملكها الموظف كما قرّرها الخادم. */
interface Projection { care: boolean; operational?: boolean; schedule: boolean; balances: boolean }
/** المرشّحات التي تحتاج بيانات العلاج — تُخفى لمن لا يملكها. */
const CARE_FILTERS: readonly PatientListFilter[] = ["alert", "ortho"];

export default function PatientsPage() {
  /* الهوية الموحّدة (M2): القائمة تُقرأ بنطاق المرضى وبإسقاط الصلاحيات، والملف يفتح
     الملف الموحّد المُسقط (components/patient/CanonicalPatientProfile). */
  const session = useSession();
  const canonical = session?.canonical === true;
  const canCreate = !canonical || session?.isOwner === true || session?.capabilities?.includes("patients.create") === true;
  const [created, setCreated] = useState<string | null>(null);
  const [projection, setProjection] = useState<Projection | null>(null);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<PatientSummary[]>([]);
  /* (PAT-1) المرشّح والترتيب على الخادم — يعملان على كل المرضى لا على الصفحة المعروضة. */
  const [filter, setFilter] = useState<PatientListFilter>("all");
  /* (PAT-3) علَمٌ بعينه فوق أي مرشّح — من قائمة الإعداد. */
  const [flag, setFlag] = useState("");
  const flagList = parseFlagList(useSetting("patients.flags"));
  const [sort, setSort] = useState<PatientListSort>("recent");
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(25);
  const [browsing, setBrowsing] = useState(true);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);

  const filteredResults = results;

  // رقم الطلب الأحدث: ردٌّ متأخر لمرشّح سابق لا يكتب فوق نتيجة المرشّح الحالي.
  const latestRequest = useRef(0);

  const load = useCallback(async (term: string, targetPage: number) => {
    const requestId = ++latestRequest.current;
    const isStale = () => requestId !== latestRequest.current;
    setLoading(true);
    try {
      const url = term.trim().length >= 2
        ? `/api/patients?q=${encodeURIComponent(term.trim())}`
        : `/api/patients?page=${targetPage}&filter=${filter}&sort=${sort}${flag ? `&flag=${encodeURIComponent(flag)}` : ""}`;
      const response = await fetch(url, { cache: "no-store" });
      const payload = await response.json();
      if (isStale()) return;
      if (!response.ok) throw new Error(payload?.message ?? "تعذّر التحميل.");
      if (Array.isArray(payload)) {
        setResults(payload as PatientSummary[]);
        setBrowsing(false);
      } else {
        const result = payload as PageResult;
        setProjection(result.projection ?? null);
        setResults(result.rows);
        setTotal(result.total);
        setPageSize(result.pageSize);
        setBrowsing(true);
      }
      setError(null);
    } catch (loadError) {
      if (isStale()) return;
      setError(loadError instanceof Error ? loadError.message : "تعذّر التحميل.");
    } finally {
      if (!isStale()) setLoading(false);
    }
  }, [filter, sort, flag]);

  // بحث بعد توقف الكتابة لا مع كل حرف: طلبٌ لكل حرف يُثقل الاتصال ويعيد نتيجة «مح»
  // بعد أن كتبت الاستقبال «محمد».
  useEffect(() => {
    const timer = setTimeout(() => { void load(query, page); }, 300);
    return () => clearTimeout(timer);
  }, [query, page, load]);

  const lastPage = Math.max(0, Math.ceil(total / pageSize) - 1);

  return (
    <main className="mx-auto max-w-3xl p-4 pb-24">
      <header className="mb-4 flex items-start justify-between gap-3">
        <div>
          <h1 className="text-xl font-extrabold leading-tight">المرضى</h1>
          <p className="text-xs text-slate-500">
            {browsing && total > 0 ? `${total} مريضًا مسجّلًا` : "ابحث بالاسم أو رقم الجوال أو رقم الملف"}
          </p>
        </div>
        {!canCreate ? null : (
          <button
            onClick={() => setAdding((open) => !open)}
            className="shrink-0 rounded-xl bg-brand-orange px-4 py-2 text-sm font-extrabold text-white"
          >
            {adding ? "إغلاق" : "+ مريض جديد"}
          </button>
        )}
      </header>

      {adding && canCreate ? (
        <NewPatientForm
          canonical={canonical}
          onCreated={(patient) => {
            // الهوية الموحّدة: ملف المريض لم يُنقل بعد، فيُعلن الإنشاء هنا وتُحدَّث القائمة.
            if (!canonical) { window.location.href = `/patients/${patient.id}`; return; }
            setAdding(false);
            setCreated(`أُنشئ ملف ${patient.fullName ?? ""} برقم ${patient.patientNumber ?? ""}.`);
            void load(query, page);
          }}
          onCancel={() => setAdding(false)}
        />
      ) : null}
      {created ? (
        <p role="status" className="mb-3 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-2 text-sm font-bold text-emerald-800">{created}</p>
      ) : null}

      <input
        value={query}
        onChange={(event) => { setQuery(event.target.value); setPage(0); }}
        placeholder="اسم المريض أو رقمه"
        aria-label="بحث عن مريض"
        className="mb-3 w-full rounded-2xl border border-slate-200 bg-white px-4 py-3 text-base outline-none focus:border-brand-blue"
      />

      {/* (PAT-1) مرشّحات القائمة — على كل المرضى — والترتيب. تظهر في التصفّح؛ البحث يتجاوزها. */}
      {!query.trim() ? (
        <div className="mb-4 flex flex-wrap items-center gap-1.5">
          {(Object.entries(PATIENT_LIST_FILTERS) as [PatientListFilter, string][]).filter(([key]) => filterAllowed(key, projection)).map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => { setFilter(key); setPage(0); }}
              aria-pressed={filter === key}
              className={`rounded-xl px-3 py-1.5 text-xs font-bold transition-all ${
                filter === key
                  ? "bg-navy-800 text-white shadow-xs"
                  : "border border-slate-200 bg-white text-slate-600 hover:bg-slate-50"
              }`}
            >
              {label}{filter === key && browsing ? ` (${total})` : ""}
            </button>
          ))}
          <select
            value={sort}
            onChange={(event) => { setSort(event.target.value as PatientListSort); setPage(0); }}
            aria-label="ترتيب القائمة"
            className="mr-auto rounded-xl border border-slate-200 bg-white px-2 py-1.5 text-xs font-bold text-slate-600"
          >
            {(Object.entries(PATIENT_LIST_SORTS) as [PatientListSort, string][]).filter(([key]) => key !== "last_visit" || projection?.schedule !== false).map(([key, label]) => (
              <option key={key} value={key}>ترتيب: {label}</option>
            ))}
          </select>
          {flagList.length > 0 && (projection === null || projection.care || projection.operational) ? (
            <select
              value={flag}
              onChange={(event) => { setFlag(event.target.value); setPage(0); }}
              aria-label="علَم"
              className="min-w-0 max-w-full rounded-xl border border-slate-200 bg-white px-2 py-1.5 text-xs font-bold text-slate-600"
            >
              <option value="">كل الأعلام</option>
              {flagList.map((item) => <option key={item} value={item}>🏷️ {item}</option>)}
            </select>
          ) : null}
        </div>
      ) : null}

      {error ? (
        <p role="alert" className="mb-4 rounded-xl border border-red-200 bg-red-50 px-4 py-2 text-sm text-red-700">{error}</p>
      ) : null}

      {loading && results.length === 0 ? (
        <p className="rounded-2xl border border-slate-200 bg-white p-6 text-center text-sm text-slate-400">جارٍ التحميل…</p>
      ) : filteredResults.length === 0 ? (
        <p className="rounded-2xl border border-slate-200 bg-white p-6 text-center text-sm text-slate-400">
          {query.trim() || filter !== "all" || flag ? "لا توجد نتائج مطابقة لخيارات البحث أو الفلتر." : "لا مرضى مسجّلون بعد."}
        </p>
      ) : (
        <ul className="space-y-2">
          {filteredResults.map((patient) => (
            <li key={patient.id} className="flex items-center gap-2">
              <PatientRowFrame href={`/patients/${patient.id}`}>
                {patient.photoDocumentId ? (
                  <img src={`/api/documents/${patient.photoDocumentId}`} alt="" loading="lazy"
                    className="h-10 w-10 shrink-0 rounded-xl object-cover" />
                ) : null}
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-base font-extrabold text-navy-900">{patient.fullName}</span>
                  {patient.phone ? (
                    <span className="block text-xs text-slate-500 font-medium" dir="ltr">{patient.phone}</span>
                  ) : (
                    <span className="block text-xs text-amber-600 font-semibold">بلا رقم — لا يمكن تذكيره</span>
                  )}
                  {/* التنبيه الطبي يظهر في القائمة لا في الملف وحده: يُقرأ قبل أن يُفتح السجل */}
                  {patient.medicalAlert ? (
                    <span className="mt-1.5 inline-block rounded-lg bg-red-50 border border-red-200 px-2 py-0.5 text-[11px] font-bold text-red-700">
                      ⚠ {patient.medicalAlert}
                    </span>
                  ) : patient.hasMedicalAlert ? (
                    <span className="mt-1.5 inline-block rounded-lg bg-amber-50 border border-amber-200 px-2 py-0.5 text-[11px] font-bold text-amber-800">
                      ⚠ يوجد تنبيه طبي — نسّق مع الطبيب قبل الحجز
                    </span>
                  ) : null}
                  {/* (PAT-1) ما يُسأل عنه قبل فتح الملف: العمر، التقويم، آخر زيارة، الموعد القادم، المستحق. */}
                  <span className="mt-1.5 flex flex-wrap gap-1.5 text-[11px] font-bold [overflow-wrap:anywhere]">
                    <PatientFlagChips flags={patient.flags} />
                    {patient.age != null ? <span className="text-slate-500">{ageText(patient.age)}</span> : null}
                    {patient.activeOrtho ? (
                      <span className="rounded-lg border border-indigo-200 bg-indigo-50 px-1.5 text-indigo-700">تقويم نشط</span>
                    ) : null}
                    {patient.lastVisitAt ? (
                      <span className="text-slate-500">آخر زيارة {new Date(patient.lastVisitAt).toLocaleDateString("ar-YE-u-nu-latn")}</span>
                    ) : null}
                    {patient.nextAppointment ? (
                      <span className="rounded-lg border border-emerald-200 bg-emerald-50 px-1.5 text-emerald-700">
                        موعد {patient.nextAppointment.date} {patient.nextAppointment.time}
                      </span>
                    ) : null}
                    {(patient.balances ?? []).map((balance) => (
                      <span key={balance.currency} className="rounded-lg border border-amber-200 bg-amber-50 px-1.5 text-amber-800">
                        عليه {formatMoney(balance.dueMinor, balance.currency)}
                      </span>
                    ))}
                  </span>
                </span>
                <span className="max-w-[45%] shrink-0 text-xs font-mono font-bold text-slate-400 bg-slate-50 border border-slate-200 rounded-lg px-2 py-1 [overflow-wrap:anywhere]">
                  {patient.patientNumber}
                </span>
              </PatientRowFrame>
              <OwnerRecordActionMenu
                entityKind="patient"
                entityId={patient.id}
                entityLabel={`${patient.patientNumber} — ${patient.fullName}`}
                onCompleted={() => void load(query, page)}
              />
            </li>
          ))}
        </ul>
      )}

      {browsing && lastPage > 0 ? (
        <div className="mt-4 flex items-center justify-between gap-2">
          <button
            onClick={() => setPage((current) => Math.max(0, current - 1))}
            disabled={page === 0}
            className="rounded-xl border border-slate-200 bg-white px-4 py-2 text-sm font-bold disabled:opacity-40"
          >
            السابق
          </button>
          <span className="text-xs font-bold text-slate-400">صفحة {page + 1} من {lastPage + 1}</span>
          <button
            onClick={() => setPage((current) => Math.min(lastPage, current + 1))}
            disabled={page >= lastPage}
            className="rounded-xl border border-slate-200 bg-white px-4 py-2 text-sm font-bold disabled:opacity-40"
          >
            التالي
          </button>
        </div>
      ) : null}
    </main>
  );
}

/** المرشّح يظهر فقط إن كانت بياناته ضمن إسقاط الموظف (الجلسة القديمة: كلها). */
function filterAllowed(filter: PatientListFilter, projection: Projection | null): boolean {
  if (!projection) return true;
  if (filter === "debt") return projection.balances;
  if (filter === "no_next") return projection.schedule;
  if (CARE_FILTERS.includes(filter)) return projection.care || projection.operational === true;
  return true;
}

function DuplicateFrame({ href, children }: { href: string | null; children: React.ReactNode }) {
  const className = "flex flex-wrap items-center gap-2 rounded-lg bg-white px-3 py-2 text-xs hover:bg-slate-50";
  return href ? <a href={href} target="_blank" rel="noopener" className={className}>{children}</a> : <div className={className}>{children}</div>;
}

function PatientRowFrame({ href, children }: { href: string | null; children: React.ReactNode }) {
  const className = "flex min-w-0 flex-1 items-center justify-between gap-3 rounded-2xl border border-slate-200 bg-white p-4 hover:border-slate-300 transition-colors shadow-2xs";
  return href ? <a href={href} className={className}>{children}</a> : <div className={className} data-testid="patient-row">{children}</div>;
}

function NewPatientForm({ canonical, onCreated, onCancel }: {
  /** الهوية الموحّدة: لا رصيد سابق ولا ربط عائلة (لم يُنقلا بعد)، والمرشّحون لا يُكشفون إلا لمن نطاقه كل المرضى. */
  canonical: boolean;
  onCreated: (patient: { id: number; patientNumber?: string; fullName?: string }) => void;
  onCancel: () => void;
}) {
  const [fullName, setFullName] = useState("");
  const [phone, setPhone] = useState("");
  const [gender, setGender] = useState<Gender>("unknown");
  const [birthYear, setBirthYear] = useState("");
  const [medicalAlert, setMedicalAlert] = useState("");
  const [previous, setPrevious] = useState(EMPTY_PREVIOUS_BALANCE);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [duplicates, setDuplicates] = useState<{ matches: DuplicateMatch[]; attempt: PatientCreateAttempt } | null>(null);
  /* (PAT-4) «ربط بعائلة …» — اقتراحٌ من الجوال، لا يُربط إلا باختيار. */
  const [familyChoice, setFamilyChoice] = useState<FamilyLinkChoice | null>(null);

  const warningGuard = useRef(createPatientDuplicateWarningGuard());
  const nameInput = useRef<HTMLInputElement>(null);
  const invalidateWarning = useCallback(() => {
    warningGuard.current.edit();
    setDuplicates(null);
    setError(null);
  }, []);
  const changeFamily = useCallback((choice: FamilyLinkChoice | null) => {
    invalidateWarning();
    setFamilyChoice(choice);
  }, [invalidateWarning]);
  const reviewName = () => {
    invalidateWarning();
    nameInput.current?.focus();
  };

  const send = async (confirmDuplicate: boolean, reviewed?: PatientCreateAttempt) => {
    const fields = { fullName, phone, gender, birthYear, medicalAlert, ...(canonical ? {} : previousBalancePayload(previous)) };
    const family = !canonical && familyChoice ? { ...familyChoice } : null;
    const started = warningGuard.current.begin(JSON.stringify([fields, family]), confirmDuplicate, reviewed);
    if (started.kind === "busy") return;
    if (started.kind === "stale") {
      reviewName();
      setError(PATIENT_CREATE_RECHECK);
      return;
    }
    const { attempt } = started;
    setDuplicates(null);
    setError(null);
    setBusy(true);
    try {
      const response = await fetch("/api/patients", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...fields, confirmDuplicate }),
      });
      const payload = await response.json().catch(() => null);
      if (response.status === 409 && Array.isArray(payload?.duplicates) && (payload.duplicates.length > 0 || (canonical && payload.disclosed === false))) {
        if (warningGuard.current.warn(attempt)) {
          setDuplicates({ matches: payload.duplicates as DuplicateMatch[], attempt });
          setError(payload?.message ?? null);
        } else {
          setError(PATIENT_CREATE_RECHECK);
        }
        return;
      }
      if (!response.ok) { setError(payload?.message ?? "تعذّر الحفظ."); return; }
      if (!Number.isSafeInteger(payload?.id) || payload.id <= 0) {
        setError(PATIENT_CREATE_UNCERTAIN);
        return;
      }
      if (typeof payload?.warning === "string") window.alert(payload.warning);
      const familyWarning = await linkNewPatientToFamily(payload.id, family);
      if (familyWarning) window.alert(familyWarning);
      onCreated(payload as { id: number });
    } catch {
      setError(PATIENT_CREATE_UNCERTAIN);
    } finally {
      warningGuard.current.finish(attempt);
      setBusy(false);
    }
  };

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    void send(false);
  };

  return (
    <form onSubmit={submit} className="mb-4 rounded-2xl border border-brand-blue bg-white p-4">
      {/* الحد الأدنى فقط هنا: الاسم يكفي لفتح سجل، والبقية تُكمَّل من الملف لاحقًا.
          نموذجٌ من ثمانية حقول أمام مريض واقف ينتهي بسجلات نصف فارغة أو بلا سجل. */}
      <h2 className="mb-3 text-sm font-bold">مريض جديد</h2>

      {/*
        التحذير يُعرض **قبل** الحفظ لا بعده: بعد الحفظ يصير دمج ملفين عملًا محاسبيًا
        لا زرًّا. وكلٌّ منهم رابطٌ يُفتح — لأن القرار يحتاج النظر في الملف نفسه، لا
        في سطر يقول «قد يكون مكررًا».
      */}
      {duplicates ? (
        <div className="mb-3 rounded-xl border-2 border-warning-300 bg-warning-50 p-3">
          <p className="mb-2 text-xs font-bold text-warning-900">
            {error ?? "قد يكون هذا المريض مسجّلًا سلفًا."}
          </p>
          <ul className="mb-3 space-y-1.5">
            {duplicates.matches.map((match) => (
              <li key={match.patient.id}>
                <DuplicateFrame href={canonical ? null : `/patients/${match.patient.id}`}>
                  <span className="font-bold text-navy-900">{match.patient.fullName}</span>
                  <span className="font-semibold text-slate-400 ltr-nums">{match.patient.patientNumber}</span>
                  {match.patient.phone ? (
                    <span className="font-semibold text-slate-400 ltr-nums">{match.patient.phone}</span>
                  ) : null}
                  <span className="mr-auto rounded-full bg-warning-100 px-2 py-0.5 font-bold text-warning-900">
                    {MATCH_LABEL[match.reason]}
                  </span>
                </DuplicateFrame>
              </li>
            ))}
          </ul>
          <div className="flex flex-wrap gap-2">
            <button type="button" onClick={() => void send(true, duplicates.attempt)} disabled={busy}
              className="rounded-xl bg-warning-500 px-4 py-2 text-xs font-bold text-white disabled:opacity-40">
              ليس أحدهم — أضف مريضًا جديدًا
            </button>
            <button type="button" onClick={reviewName} disabled={busy}
              className="rounded-xl border border-slate-200 bg-white px-4 py-2 text-xs font-bold text-navy-800">
              تراجع
            </button>
          </div>
        </div>
      ) : null}
      <input
        ref={nameInput}
        value={fullName}
        onChange={(event) => { invalidateWarning(); setFullName(event.target.value); }}
        placeholder="الاسم الكامل"
        aria-label="الاسم الكامل"
        autoFocus
        className="mb-2 w-full rounded-xl border border-slate-200 px-3 py-2.5 text-sm outline-none focus:border-brand-blue"
      />
      <div className="mb-2 flex flex-wrap gap-2">
        <input
          value={phone}
          onChange={(event) => { invalidateWarning(); setPhone(event.target.value); setFamilyChoice(null); }}
          placeholder="رقم الجوال"
          aria-label="رقم الجوال"
          dir="ltr"
          inputMode="tel"
          className="min-w-[9rem] flex-1 rounded-xl border border-slate-200 px-3 py-2.5 text-sm outline-none focus:border-brand-blue"
        />
        <input
          value={birthYear}
          onChange={(event) => { invalidateWarning(); setBirthYear(event.target.value); }}
          placeholder="سنة الميلاد"
          aria-label="سنة الميلاد"
          dir="ltr"
          inputMode="numeric"
          className="w-28 rounded-xl border border-slate-200 px-3 py-2.5 text-sm outline-none focus:border-brand-blue"
        />
      </div>
      {!canonical && (<div className="mb-2">
        <FamilyLinkSuggestion phone={phone} value={familyChoice} onChange={changeFamily} />
      </div>)}
      <div className="mb-2 flex gap-2">
        {(["male", "female", "unknown"] as Gender[]).map((option) => (
          <button
            key={option}
            type="button"
            onClick={() => { invalidateWarning(); setGender(option); }}
            className={`flex-1 rounded-xl border px-3 py-2 text-sm font-bold ${
              gender === option ? "border-brand-blue bg-brand-blue text-white" : "border-slate-200 bg-white text-slate-600"
            }`}
          >
            {GENDER_LABEL[option]}
          </button>
        ))}
      </div>
      <input
        value={medicalAlert}
        onChange={(event) => { invalidateWarning(); setMedicalAlert(event.target.value); }}
        placeholder="تنبيه طبي (اختياري) — حساسية، سكري، مميعات دم"
        aria-label="تنبيه طبي"
        className="mb-3 w-full rounded-xl border border-slate-200 px-3 py-2.5 text-sm outline-none focus:border-brand-blue"
      />
      {!canonical && (<div className="mb-3">
        <PreviousBalanceFields value={previous} onChange={(next) => { invalidateWarning(); setPrevious(next); }} />
      </div>)}
      {error ? (
        <p role="alert" className="mb-3 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>
      ) : null}
      <div className="flex gap-2">
        <button
          type="submit"
          disabled={busy || fullName.trim().length < 2}
          className="flex-1 rounded-xl bg-brand-orange py-2.5 text-sm font-extrabold text-white disabled:opacity-50"
        >
          {busy ? "جارٍ الحفظ…" : "احفظ وافتح الملف"}
        </button>
        <button
          type="button"
          onClick={onCancel}
          className="rounded-xl border border-slate-300 bg-white px-4 py-2.5 text-sm font-bold text-slate-600"
        >
          إلغاء
        </button>
      </div>
    </form>
  );
}
