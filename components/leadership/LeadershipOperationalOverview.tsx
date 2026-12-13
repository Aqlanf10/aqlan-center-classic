"use client";

import { useEffect, useRef, useState } from "react";
import { useSession } from "../SessionProvider";
import styles from "./leadership.module.css";
import { STATUS_LABEL } from "@/lib/appointment-lifecycle";
import {
  canReadOperationalOverview,
  decodeOperationalOverview,
  OPERATIONAL_PAGE_SIZE,
  operationalPatientHref,
  type OperationalItem,
  type OperationalLane,
  type OperationalOverview,
  type OperationalSection,
  type OperationalSource,
} from "@/lib/leadership-operations";

const button = styles.smallButton;
const sourceTitle: Record<OperationalSource, string> = {
  appointments: "مواعيد لم يحضر أصحابها أو أُلغيت",
  referrals: "نتائج إحالات بانتظار مراجعة الطبيب",
};
const stateLabel: Record<OperationalItem["state"], string> = {
  needs_review: "يحتاج مراجعة؛ لا دليل حجز بديل مرتبط",
  history_review: "تعارض في الحضور أو الروابط؛ راجع السجل",
  replacement_active: "حجز بديل قائم موثّق",
  replacement_finished: "الحجز البديل انتهى بحسب حالة الموعد",
  replacement_terminal: "الحجز البديل أيضًا لم يحضر صاحبه أو أُلغي",
  awaiting_referrer: "النتيجة مسجّلة؛ لم تُسجّل مراجعة الطبيب",
};
const appointmentStatus = (status: string) =>
  STATUS_LABEL[status as keyof typeof STATUS_LABEL] ??
  (status === "in_progress" ? "قيد العلاج" : "حالة تحتاج مراجعة");

function instant(value: string, timeZone: string): string {
  const date = new Date(value);
  return Number.isFinite(date.getTime())
    ? new Intl.DateTimeFormat("ar-YE", {
        timeZone,
        dateStyle: "short",
        timeStyle: "short",
      }).format(date)
    : "وقت غير معروف";
}

/** Session-keyed child: logout/role or account changes unmount pending reads and all patient data. */
export function LeadershipOperationalOverview() {
  const session = useSession();
  if (!session || !canReadOperationalOverview(session.role)) return null;
  return <OperationalOverviewPanel key={`${session.username}:${session.role}`} />;
}

export function OperationalOverviewPanel() {
  const [day, setDay] = useState("");
  const [lane, setLane] = useState<OperationalLane>("all");
  const [pages, setPages] = useState({ appointments: 0, referrals: 0 });
  const [revision, setRevision] = useState(0);
  const [read, setRead] = useState<{
    key: string;
    data: OperationalOverview | null;
    error: string | null;
    defaultDay: string;
  }>({ key: "", data: null, error: null, defaultDay: "" });
  const [stale, setStale] = useState(false);
  const sequence = useRef(0);
  const initialDay = useRef("");
  const requestKey = JSON.stringify([day, lane, pages.appointments, pages.referrals, revision]);
  const current = read.key === requestKey;
  const data = current ? read.data : null;
  const error = current ? read.error : null;
  const loading = !current || (!data && !error);
  const refresh = () => {
    setStale(false);
    setRevision((value) => value + 1);
  };

  useEffect(() => {
    const request = ++sequence.current;
    const controller = new AbortController();
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, 20_000);
    const params = new URLSearchParams({
      lane,
      appointmentPage: String(pages.appointments),
      referralPage: String(pages.referrals),
    });
    if (day || initialDay.current) params.set("day", day || initialDay.current);
    setStale(false);
    void (async () => {
      try {
        const response = await fetch(`/api/executive/operations?${params}`, {
          cache: "no-store",
          signal: controller.signal,
        });
        const payload = await response.json();
        if (!response.ok)
          throw new Error(
            response.status === 401 || response.status === 403
              ? "انتهت الجلسة أو تغيّرت الصلاحية. سجّل الدخول من جديد."
              : "تعذّر تحميل المراجعة التشغيلية. أعد المحاولة.",
          );
        const verified = decodeOperationalOverview(payload, params.get("day"), lane);
        if (!verified) throw new Error("تعذّر التحقق من نتيجة القراءة. أعد المحاولة.");
        if (request === sequence.current && !controller.signal.aborted) {
          initialDay.current = verified.day;
          setRead({ key: requestKey, data: verified, error: null, defaultDay: verified.day });
        }
      } catch (failure) {
        if (request !== sequence.current || (controller.signal.aborted && !timedOut)) return;
        setRead((prev) => ({
          key: requestKey,
          data: null,
          error: timedOut
            ? "استغرقت القراءة وقتًا طويلًا. العدد غير معروف؛ أعد المحاولة."
            : failure instanceof Error
              ? failure.message
              : "تعذّر تحميل المراجعة التشغيلية. أعد المحاولة.",
          defaultDay: prev.defaultDay,
        }));
      } finally {
        clearTimeout(timeout);
      }
    })();
    return () => {
      clearTimeout(timeout);
      controller.abort();
    };
  }, [requestKey, day, lane, pages.appointments, pages.referrals]);

  useEffect(() => {
    const markStale = () => setStale(true);
    const onVisibility = () => {
      if (document.visibilityState === "visible") markStale();
    };
    window.addEventListener("focus", markStale);
    window.addEventListener("online", markStale);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("focus", markStale);
      window.removeEventListener("online", markStale);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  return (
    <section
      aria-labelledby="operational-title"
      className={styles.panel}
      data-testid="leadership-operations"
    >
      <div className={styles.sectionHeading}>
        <div className="min-w-0">
          <p className={styles.eyebrow}>مراجعة الإدارة · قراءة فقط</p>
          <h2 id="operational-title" className={styles.recordHeading}>
            مراجعات المواعيد ونتائج الإحالات
          </h2>
        </div>
        <button type="button" className={button} onClick={refresh} disabled={loading}>
          تحديث القراءة
        </button>
      </div>
      <p id="operational-scope" className={styles.sourceLine}>
        الحالة الحالية لأحداث اليوم المختار؛ ليست قائمة بكل المتابعات المتراكمة.
      </p>
      <div className="mt-4 flex flex-wrap items-end gap-4">
        <div className={styles.dayField}>
          <label className={styles.dayLabel} htmlFor="operational-day">
            يوم الموعد / اكتمال الإحالة
          </label>
          <input
            id="operational-day"
            type="date"
            className={styles.dayInput}
            value={day || read.defaultDay || ""}
            onChange={(event) => {
              initialDay.current = "";
              setDay(event.target.value);
              setPages({ appointments: 0, referrals: 0 });
            }}
            aria-describedby="operational-scope"
          />
        </div>
        <fieldset className="min-w-0">
          <legend className={styles.eyebrow}>نوع السجلات</legend>
          <div className={styles.pillGroup}>
            {(
              [
                ["all", "الكل"],
                ["reception", "المواعيد"],
                ["doctor", "الإحالات"],
              ] as const
            ).map(([value, label]) => (
              <button
                key={value}
                type="button"
                aria-pressed={lane === value}
                onClick={() => {
                  setLane(value);
                  setPages({ appointments: 0, referrals: 0 });
                }}
              >
                {label}
              </button>
            ))}
          </div>
        </fieldset>
      </div>
      {data && (
        <p className={styles.sourceLine}>
          يوم الأحداث: <bdi>{data.day}</bdi> · توقيت العيادة: <bdi>{data.timeZone}</bdi> · لقطة
          قراءة، لا تحديث مباشر
        </p>
      )}
      {stale && data && (
        <p role="status" className={styles.stale}>
          قد تكون السجلات تغيّرت أثناء غيابك. حدّث القراءة قبل اتخاذ قرار.
        </p>
      )}
      <div className="mt-4 min-h-24" aria-busy={loading}>
        {loading && (
          <p role="status" className={styles.sourceState}>
            جارٍ التحقق من المصادر التشغيلية… الأعداد غير معروفة بعد.
          </p>
        )}
        {error && (
          <p role="alert" className={styles.error}>
            {error} لا تُعرض أعداد قديمة أو أصفار بدل الخطأ.
          </p>
        )}
        {data && (
          <div className={styles.sourceGrid}>
            {data.sections.map((section) => (
              <OperationalSourceSection
                key={section.source}
                section={section}
                timeZone={data.timeZone}
                onPage={(page) => setPages((value) => ({ ...value, [section.source]: page }))}
                onRetry={refresh}
              />
            ))}
          </div>
        )}
      </div>
      <details className={styles.recordDetails}>
        <summary>كيف تُقرأ هذه القائمة؟</summary>
        <p className="mt-2">
          هذه قراءة للحالة الحالية، لا إعادة بناء لحالة يوم سابق. عدد المواعيد يشمل ما له حجز بديل،
          وليس عدد المتابعات غير المعالجة. الإلغاء لا يعني أن المريض تغيّب، ووقت الموعد الأصلي ليس
          موعدًا نهائيًا للمتابعة.
        </p>
        <p className="mt-2">
          مراجعة الحجز من إجراءات الاستقبال والإدارة، ومراجعة نتائج الإحالة من إجراءات الطبيب المحدد
          والإدارة بحسب الصلاحيات الحالية. اسم الطبيب سياق في السجل، لا إسناد أو قبول مسؤولية؛ لا
          يوجد مالك متابعة أو موعد نهائي مثبت هنا.
        </p>
        <p className="mt-2">
          فتح الملف لا يغلق المتابعة. الحجز البديل أو مراجعة الطبيب لا يثبتان اكتمال العلاج. شاشة
          اليوم تبقى مكان الوصول والتأخر وعدم الحضور. إسناد المتابعة ونتيجتها والتنبيهات خارج هذه
          المرحلة.
        </p>
      </details>
    </section>
  );
}

export function OperationalSourceSection({
  section,
  timeZone,
  onPage,
  onRetry,
}: {
  section: OperationalSection;
  timeZone: string;
  onPage: (page: number) => void;
  onRetry: () => void;
}) {
  return (
    <section aria-labelledby={`operational-${section.source}`} className={styles.recordCard}>
      <h3 id={`operational-${section.source}`} className={styles.recordHeading}>
        {sourceTitle[section.source]}
      </h3>
      {section.status === "error" ? (
        <div role="alert" className={styles.error}>
          <p>{section.message}</p>
          <button type="button" className={`${button} mt-2`} onClick={onRetry}>
            إعادة التحقق
          </button>
        </div>
      ) : (
        <>
          <p className={styles.sourceLine}>
            المصدر:{" "}
            {section.source === "appointments"
              ? "المواعيد وروابط الجلسات وسجل إعادة الحجز"
              : "حالة الإحالة الداخلية"}{" "}
            · وقت القراءة: <bdi>{instant(section.asOf, timeZone)}</bdi>
          </p>
          <p className="mt-2 text-sm font-bold text-navy-900">
            {section.total}{" "}
            {section.source === "appointments"
              ? "موعدًا ضمن اليوم (يشمل ما له حجز بديل)"
              : "نتيجة بانتظار مراجعة الطبيب ضمن هذا اليوم"}
          </p>
          {section.items.length === 0 ? (
            <p className={styles.empty}>
              لا سجلات مطابقة لهذا المصدر واليوم. هذا لا ينفي وجود متابعات في أيام أخرى.
            </p>
          ) : (
            <ul className={styles.evidenceList}>
              {section.items.map((item) => {
                const needsAttention =
                  item.state === "needs_review" ||
                  item.state === "history_review" ||
                  item.state === "replacement_terminal" ||
                  item.state === "awaiting_referrer";
                return (
                  <li key={item.id} className={styles.recordRow}>
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0 break-words">
                        <p className="text-sm font-bold text-navy-900">
                          {item.patientName}{" "}
                          <bdi className="text-xs font-normal text-slate-500">
                            {item.patientNumber}
                          </bdi>
                        </p>
                        <p className="mt-1 text-xs text-slate-600">
                          {section.source === "appointments"
                            ? `موعد #${item.id} · ${appointmentStatus(item.status)} · ${item.eventAt}`
                            : `إحالة #${item.id} · اكتملت: ${instant(item.eventAt, timeZone)}`}
                        </p>
                      </div>
                      <a
                        className={button}
                        href={operationalPatientHref(item, section.source)}
                      >
                        {section.source === "appointments"
                          ? "مراجعة الملخص والمواعيد"
                          : "مراجعة الإحالات"}
                      </a>
                    </div>
                    <p
                      className={`mt-2 text-sm font-bold ${
                        needsAttention ? styles.attention : styles.status
                      }`}
                    >
                      {stateLabel[item.state]}
                    </p>
                    {item.replacement && (
                      <details className="mt-1 text-xs leading-5 text-slate-600">
                        <summary className="cursor-pointer font-bold text-navy-800">
                          تفاصيل الحجز البديل
                        </summary>
                        <p className="mt-1 break-words">
                          موعد #{item.replacement.id} ·{" "}
                          <bdi>
                            {item.replacement.date} {item.replacement.time}
                          </bdi>{" "}
                          · {appointmentStatus(item.replacement.status)} · سجل #
                          {item.replacement.auditId} بتاريخ{" "}
                          <bdi>{instant(item.replacement.recordedAt, timeZone)}</bdi>
                          {item.plannedVisitId ? ` · جلسة #${item.plannedVisitId}` : ""}
                        </p>
                      </details>
                    )}
                    {section.source === "referrals" && (
                      <p className="mt-1 text-xs leading-5 text-slate-600">
                        طبيب مراجعة النتيجة: {item.reviewDoctor || "غير محدّد في السجل"}.
                      </p>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          {section.total > 0 && (
            <nav
              aria-label={`صفحات ${sourceTitle[section.source]}`}
              className={styles.pagination}
            >
              <span>
                عرض {section.page * OPERATIONAL_PAGE_SIZE + 1}–
                {section.page * OPERATIONAL_PAGE_SIZE + section.items.length} من {section.total}
              </span>
              <div className="flex gap-2">
                <button
                  type="button"
                  disabled={section.page === 0}
                  onClick={() => onPage(section.page - 1)}
                >
                  السابق
                </button>
                <button
                  type="button"
                  disabled={!section.hasMore}
                  onClick={() => onPage(section.page + 1)}
                >
                  التالي
                </button>
              </div>
            </nav>
          )}
        </>
      )}
    </section>
  );
}
