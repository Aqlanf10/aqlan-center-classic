"use client";

import { quotedCsvCell } from "@/lib/csv";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Clock, Download, LogOut, Plus } from "lucide-react";
import { useHrStaffSelection } from "./HrNavigation";
import { Modal } from "@/components/Modal";
import { HrHistoryLauncher } from "./HistoryEditor";
import { CLINIC_ZONE_FALLBACK } from "@/lib/clinicZone";
import { clinicDateString, clinicLocalDateTimeToIso } from "@/lib/schedule";
import { promptTopLevelOrInline } from "@/lib/hr-inline-dialog";
import {
  HR_ATTENDANCE_STATUS_LABELS,
} from "@/lib/hr-contracts-attendance-shared";

type AttendanceItem = import("@/lib/hr-contracts-attendance-shared").HrAttendanceRecordView;
type CorrectionItem = import("@/lib/hr-contracts-attendance-shared").HrAttendanceCorrectionView;
type ScheduleItem = import("@/lib/hr-contracts-attendance-shared").HrWorkScheduleView;

interface StaffOption {
  id: number;
  fullName: string;
  jobTitle?: string;
}

type RangeMode = "day" | "week" | "month";

const clinicClock = (instant: string) =>
  new Intl.DateTimeFormat("en-GB", {
    timeZone: CLINIC_ZONE_FALLBACK,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(instant));

function computeRangeStart(anchorDate: string, mode: RangeMode): string {
  if (!anchorDate || mode === "day") return anchorDate;
  if (mode === "month") return `${anchorDate.slice(0, 7)}-01`;
  const [y, m, d] = anchorDate.split("-").map(Number);
  if (!y || !m || !d) return anchorDate;
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() - 6);
  return dt.toISOString().slice(0, 10);
}

export function HrAttendancePanel({ isAdmin = false }: { isAdmin?: boolean }) {
  const [subTab, setSubTab] = useState<"records" | "corrections" | "schedules">("records");
  const [records, setRecords] = useState<AttendanceItem[]>([]);
  const [corrections, setCorrections] = useState<CorrectionItem[]>([]);
  const [schedules, setSchedules] = useState<ScheduleItem[]>([]);
  const [staffOptions, setStaffOptions] = useState<StaffOption[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Filters
  const [selectedDate, setSelectedDate] = useState(() => clinicDateString(new Date(), CLINIC_ZONE_FALLBACK));
  const [rangeMode, setRangeMode] = useState<RangeMode>("day");
  const [selectedStaff, setSelectedStaff] = useHrStaffSelection();
  const [searchQuery, setSearchQuery] = useState("");
  const alive = useRef(false);
  const readSequence = useRef(0);
  useLayoutEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      readSequence.current++;
    };
  }, []);
  const [statusFilter, setStatusFilter] = useState("");

  // Punch modal / quick punch
  const [punchModalOpen, setPunchModalOpen] = useState(false);
  const [punchStaffId, setPunchStaffId] = useState("");
  const [punchType, setPunchType] = useState<"check_in" | "check_out">("check_in");
  const [punchTime, setPunchTime] = useState("");
  const [punchNote, setPunchNote] = useState("");
  const [punchError, setPunchError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  // Correction request modal
  const [correctionModalOpen, setCorrectionModalOpen] = useState(false);
  const [selectedRecordForCorrection, setSelectedRecordForCorrection] = useState<AttendanceItem | null>(null);
  const [reqCheckInDate, setReqCheckInDate] = useState("");
  const [reqCheckOutDate, setReqCheckOutDate] = useState("");
  const [reqCheckIn, setReqCheckIn] = useState("");
  const [reqCheckOut, setReqCheckOut] = useState("");
  const [reqReason, setReqReason] = useState("");
  const [correctionFormError, setCorrectionFormError] = useState<string | null>(null);

  // Inline correction decision state (used inside embedded preview frames)
  const [decidingCorrection, setDecidingCorrection] = useState<{
    id: number;
    decision: "approved" | "rejected";
    reason: string;
  } | null>(null);
  const [decisionError, setDecisionError] = useState<string | null>(null);

  // Schedule create modal
  const [scheduleModalOpen, setScheduleModalOpen] = useState(false);
  const [historyStaffId, setHistoryStaffId] = useState("");
  const [schedStaffId, setSchedStaffId] = useState("");
  const [schedName, setSchedName] = useState("");
  const [schedPattern, setSchedPattern] = useState("morning");
  const [schedStart, setSchedStart] = useState("08:00");
  const [schedEnd, setSchedEnd] = useState("16:00");
  const [schedSecondStart, setSchedSecondStart] = useState("16:00");
  const [schedSecondEnd, setSchedSecondEnd] = useState("20:00");
  const [schedDays, setSchedDays] = useState<number[]>([0, 1, 2, 3, 4, 6]);
  const [scheduleFormError, setScheduleFormError] = useState<string | null>(null);

  const loadAttendance = useCallback(async () => {
    if (!alive.current) return;
    const sequence = ++readSequence.current;
    setLoading(true);
    setRecords([]);
    try {
      const params = new URLSearchParams();
      if (selectedDate) {
        params.set("startDate", computeRangeStart(selectedDate, rangeMode));
        params.set("endDate", selectedDate);
      }
      if (selectedStaff) params.set("staffId", selectedStaff);
      if (statusFilter) params.set("status", statusFilter);

      const res = await fetch(`/api/hr/attendance?${params.toString()}`, { cache: "no-store" });
      if (!res.ok) throw new Error("تعذّر تحميل سجلات الدوام.");
      const data = await res.json();
      if (!alive.current || sequence !== readSequence.current) return;
      if (!Array.isArray(data) || (selectedStaff && data.some((row) => String(row.staffId) !== selectedStaff))) {
        throw new Error("تعذّر التحقق من سجلات الموظف المختار.");
      }
      setRecords(data);
      setError(null);
    } catch (err: any) {
      if (alive.current && sequence === readSequence.current) {
        setError(err?.message || "حدث خطأ أثناء تحميل الحضور.");
      }
    } finally {
      if (alive.current && sequence === readSequence.current) setLoading(false);
    }
  }, [selectedDate, rangeMode, selectedStaff, statusFilter]);

  useLayoutEffect(() => {
    setRecords([]);
    setLoading(true);
    return () => {
      readSequence.current++;
    };
  }, [loadAttendance]);

  const loadCorrections = useCallback(async () => {
    if (!isAdmin) return;
    try {
      const res = await fetch("/api/hr/attendance/corrections", { cache: "no-store" });
      if (res.ok) {
        const data = await res.json();
        if (alive.current && Array.isArray(data)) setCorrections(data);
      }
    } catch {
      // Non-fatal auxiliary load
    }
  }, [isAdmin]);

  const loadSchedules = useCallback(async () => {
    try {
      const res = await fetch("/api/hr/schedules", { cache: "no-store" });
      if (res.ok) {
        const data = await res.json();
        if (alive.current && Array.isArray(data)) setSchedules(data);
      }
    } catch {
      // Non-fatal auxiliary load
    }
  }, []);

  const loadStaff = useCallback(async () => {
    try {
      const res = await fetch(isAdmin ? "/api/hr/staff" : "/api/hr/directory", { cache: "no-store" });
      if (res.ok) {
        const data = await res.json();
        if (alive.current && Array.isArray(data)) {
          setStaffOptions(data.map((person: StaffOption) => ({ id: person.id, fullName: person.fullName })));
        }
      }
    } catch {
      // Non-fatal auxiliary load
    }
  }, [isAdmin]);

  useEffect(() => {
    void loadAttendance();
    void loadCorrections();
    void loadSchedules();
    void loadStaff();
  }, [loadAttendance, loadCorrections, loadSchedules, loadStaff]);

  const handlePunch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!punchStaffId) {
      setPunchError("يرجى اختيار الموظف.");
      return;
    }
    setSubmitting(true);
    setPunchError(null);
    try {
      const stamp = punchTime
        ? clinicLocalDateTimeToIso(selectedDate, punchTime, CLINIC_ZONE_FALLBACK)
        : new Date().toISOString();

      const res = await fetch("/api/hr/attendance", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          staffId: punchStaffId,
          punchType,
          punchTime: stamp,
          source: "manual",
          note: punchNote || null,
        }),
      });

      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.message || "تعذّر تسجيل البصمة.");
      }

      setPunchModalOpen(false);
      setPunchNote("");
      setPunchError(null);
      setNotice("تم تسجيل البصمة اليدوية بنجاح.");
      void loadAttendance();
    } catch (err: any) {
      setPunchError(err.message || "حدث خطأ أثناء تسجيل البصمة.");
    } finally {
      setSubmitting(false);
    }
  };

  const handleQuickCheckOut = async (record: AttendanceItem) => {
    if (submitting) return;
    setSubmitting(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch("/api/hr/attendance", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          staffId: String(record.staffId),
          punchType: "check_out",
          punchTime: new Date().toISOString(),
          source: "manual",
          note: "تسجيل انصراف سريع من شاشة الحضور",
        }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.message || "تعذّر تسجيل الانصراف.");
      }
      setNotice(`تم تسجيل انصراف ${record.staffName || `موظف #${record.staffId}`} بنجاح.`);
      void loadAttendance();
    } catch (err: any) {
      setError(err.message || "حدث خطأ أثناء تسجيل الانصراف.");
    } finally {
      setSubmitting(false);
    }
  };

  const handleRequestCorrection = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedRecordForCorrection || !reqReason) return;
    setSubmitting(true);
    setCorrectionFormError(null);
    try {
      const res = await fetch("/api/hr/attendance/corrections", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "request",
          attendanceRecordId: selectedRecordForCorrection.id,
          fieldCorrected: "all",
          newCheckIn: reqCheckIn ? clinicLocalDateTimeToIso(reqCheckInDate, reqCheckIn, CLINIC_ZONE_FALLBACK) : null,
          newCheckOut: reqCheckOut ? clinicLocalDateTimeToIso(reqCheckOutDate, reqCheckOut, CLINIC_ZONE_FALLBACK) : null,
          reason: reqReason,
        }),
      });

      const created = await res.json();
      if (!res.ok) throw new Error(created.message || "تعذّر رفع طلب التصحيح.");
      if (!Number.isSafeInteger(created.id) || created.status !== "pending") {
        throw new Error("رد طلب التصحيح غير مكتمل.");
      }

      setCorrectionModalOpen(false);
      setSelectedRecordForCorrection(null);
      setReqReason("");
      setCorrectionFormError(null);
      setNotice("تم رفع طلب تصحيح البصمة للمراجعة.");
      void loadAttendance();
      void loadCorrections();
    } catch (err: any) {
      setCorrectionFormError(err.message || "حدث خطأ أثناء رفع الطلب.");
    } finally {
      setSubmitting(false);
    }
  };

  const submitCorrectionDecision = async (
    id: number,
    decision: "approved" | "rejected",
    reason: string,
  ) => {
    setSubmitting(true);
    setDecisionError(null);
    try {
      const res = await fetch("/api/hr/attendance/corrections", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "decide",
          id,
          decision,
          reason,
        }),
      });
      const decided = await res.json();
      if (!res.ok) throw new Error(decided.message || "تعذّر تنفيذ القرار.");
      if (decided.id !== id || decided.status !== decision) {
        throw new Error("رد قرار التصحيح غير مكتمل.");
      }
      setDecidingCorrection(null);
      setDecisionError(null);
      setNotice(decision === "approved" ? "تم اعتماد تصحيح البصمة." : "تم رفض طلب التصحيح.");
      void loadCorrections();
      void loadAttendance();
    } catch (err: any) {
      setDecisionError(err.message || "حدث خطأ أثناء معالجة القرار.");
    } finally {
      setSubmitting(false);
    }
  };

  const handleDecideCorrection = async (id: number, decision: "approved" | "rejected") => {
    setDecisionError(null);
    const promptResult = promptTopLevelOrInline(
      decision === "approved" ? "ملاحظة الاعتماد (اختياري):" : "سبب الرفض:",
    );
    if (promptResult === "inline") {
      setDecidingCorrection({ id, decision, reason: "" });
      return;
    }
    if (promptResult === null) return;
    await submitCorrectionDecision(id, decision, promptResult);
  };

  const handleCreateSchedule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!schedName) return;
    const targetStaffId = schedStaffId || selectedStaff;
    if (!targetStaffId) {
      setScheduleFormError("اختر الموظف لتخصيص جدول العمل له.");
      return;
    }
    setSubmitting(true);
    setScheduleFormError(null);
    try {
      const res = await fetch("/api/hr/schedules", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: schedName,
          scheduleType: schedPattern,
          staffId: Number(targetStaffId),
          shiftStartTime: schedStart,
          shiftEndTime: schedEnd,
          secondShiftStart: schedPattern === "split" ? schedSecondStart : null,
          secondShiftEnd: schedPattern === "split" ? schedSecondEnd : null,
          crossesMidnight: schedEnd <= schedStart,
          workingDays: schedDays,
          effectiveFrom: selectedDate,
        }),
      });
      if (!res.ok) {
        const refused = await res.json().catch(() => ({}));
        throw new Error(refused.message || "تعذّر حفظ جدول العمل.");
      }
      setScheduleModalOpen(false);
      setSchedName("");
      setScheduleFormError(null);
      setNotice("تم حفظ جدول العمل والوردية بنجاح.");
      void loadSchedules();
    } catch (err: any) {
      setScheduleFormError(err.message || "حدث خطأ أثناء حفظ الجدول.");
    } finally {
      setSubmitting(false);
    }
  };

  const openCorrectionForRecord = (record: AttendanceItem) => {
    setSelectedRecordForCorrection(record);
    setCorrectionFormError(null);
    setReqCheckInDate(
      record.checkInActual ? clinicDateString(new Date(record.checkInActual), CLINIC_ZONE_FALLBACK) : record.attendanceDate,
    );
    setReqCheckOutDate(
      record.checkOutActual ? clinicDateString(new Date(record.checkOutActual), CLINIC_ZONE_FALLBACK) : record.attendanceDate,
    );
    setReqCheckIn(record.checkInActual ? clinicClock(record.checkInActual) : "");
    setReqCheckOut(record.checkOutActual ? clinicClock(record.checkOutActual) : "");
    setCorrectionModalOpen(true);
  };

  const filteredRecords = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return records;
    return records.filter(
      (r) =>
        (r.staffName || "").toLowerCase().includes(q) ||
        (r.staffJobTitle || "").toLowerCase().includes(q) ||
        r.attendanceDate.includes(q),
    );
  }, [records, searchQuery]);

  const metrics = useMemo(() => {
    let presentCount = 0;
    let lateCount = 0;
    let incompleteCount = 0;
    let totalMinutes = 0;
    for (const r of filteredRecords) {
      if (r.status === "present") presentCount++;
      if (r.status === "late" || r.lateMinutes > 0) lateCount++;
      if (r.status === "incomplete") incompleteCount++;
      totalMinutes += r.workMinutes || 0;
    }
    return {
      presentCount,
      lateCount,
      incompleteCount,
      totalHours: (totalMinutes / 60).toFixed(1),
    };
  }, [filteredRecords]);

  const exportAttendanceCsv = () => {
    if (filteredRecords.length === 0) return;
    const headers = ["التاريخ", "الموظف", "المسمى الوظيفي", "الدخول", "الخروج", "ساعات العمل", "تأخير (دقيقة)", "إضافي (دقيقة)", "الحالة"];
    const rows = filteredRecords.map((r) => [
      r.attendanceDate,
      r.staffName || `موظف #${r.staffId}`,
      r.staffJobTitle || "",
      r.checkInActual ? clinicClock(r.checkInActual) : "",
      r.checkOutActual ? clinicClock(r.checkOutActual) : "",
      (r.workMinutes / 60).toFixed(2),
      String(r.lateMinutes || 0),
      String(r.overtimeMinutes || 0),
      HR_ATTENDANCE_STATUS_LABELS[r.status] || r.status,
    ]);
    const csv = "\uFEFF" + [headers, ...rows].map((row) => row.map(quotedCsvCell).join(",")).join("\n");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `attendance-${selectedDate}-${rangeMode}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const pendingCorrectionsCount = corrections.filter((c) => c.status === "pending").length;

  return (
    <section aria-label="الدوام والحضور" className="space-y-4">
      {/* Sub Navigation */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-navy-100 pb-3">
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => setSubTab("records")}
            className={`rounded-xl px-4 py-2 text-sm font-semibold whitespace-nowrap shrink-0 transition ${
              subTab === "records" ? "bg-navy-800 text-white shadow-sm" : "bg-white text-navy-700 hover:bg-navy-50"
            }`}
          >
            سجل الحضور اليومي
          </button>
          {isAdmin && (
            <button
              type="button"
              onClick={() => setSubTab("corrections")}
              className={`flex items-center gap-2 rounded-xl px-4 py-2 text-sm font-semibold whitespace-nowrap shrink-0 transition ${
                subTab === "corrections"
                  ? "bg-navy-800 text-white shadow-sm"
                  : "bg-white text-navy-700 hover:bg-navy-50"
              }`}
            >
              <span>طلبات التصحيح</span>
              {pendingCorrectionsCount > 0 && (
                <span className="rounded-md bg-rose-600 px-1.5 py-0.5 text-xs tabular-nums text-white">
                  {pendingCorrectionsCount}
                </span>
              )}
            </button>
          )}
          <button
            type="button"
            onClick={() => setSubTab("schedules")}
            className={`rounded-xl px-4 py-2 text-sm font-semibold whitespace-nowrap shrink-0 transition ${
              subTab === "schedules" ? "bg-navy-800 text-white shadow-sm" : "bg-white text-navy-700 hover:bg-navy-50"
            }`}
          >
            جداول الدوام والورديات
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {subTab === "records" && filteredRecords.length > 0 && (
            <button
              type="button"
              onClick={exportAttendanceCsv}
              className="flex items-center gap-1.5 rounded-xl border border-navy-200 bg-white px-3 py-2 text-xs font-semibold whitespace-nowrap shrink-0 text-navy-700 hover:bg-navy-50"
            >
              <Download className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>تصدير CSV</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              const now = new Date();
              setPunchTime(clinicClock(now.toISOString()));
              setPunchStaffId(selectedStaff || "");
              setPunchError(null);
              setPunchModalOpen(true);
            }}
            className="flex items-center gap-2 rounded-xl bg-navy-800 px-4 py-2 text-sm font-semibold whitespace-nowrap shrink-0 text-white shadow-sm hover:bg-navy-700"
          >
            <Clock className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>تسجيل بصمة يدوية</span>
          </button>
        </div>
      </div>

      {notice && (
        <div role="status" className="flex items-center justify-between gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs font-semibold text-emerald-800">
          <span>{notice}</span>
          <button type="button" onClick={() => setNotice(null)} className="text-emerald-700 underline">
            إخفاء
          </button>
        </div>
      )}

      {subTab === "records" && (
        <div className="space-y-4">
          {/* KPI Summary Strip */}
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div className="rounded-xl border border-navy-100 bg-white p-3">
              <div className="text-xs font-semibold text-navy-500">حضور منتظم</div>
              <div className="mt-1 text-xl font-bold tabular-nums text-emerald-700">{metrics.presentCount}</div>
            </div>
            <div className="rounded-xl border border-navy-100 bg-white p-3">
              <div className="text-xs font-semibold text-navy-500">حالات تأخير</div>
              <div className="mt-1 text-xl font-bold tabular-nums text-amber-700">{metrics.lateCount}</div>
            </div>
            <div className="rounded-xl border border-navy-100 bg-white p-3">
              <div className="text-xs font-semibold text-navy-500">بصمات غير مكتملة</div>
              <div className="mt-1 text-xl font-bold tabular-nums text-rose-700">{metrics.incompleteCount}</div>
            </div>
            <div className="rounded-xl border border-navy-100 bg-white p-3">
              <div className="text-xs font-semibold text-navy-500">إجمالي الساعات المسجلة</div>
              <div className="mt-1 text-xl font-bold tabular-nums text-navy-900">{metrics.totalHours} س</div>
            </div>
          </div>

          {/* Filters Bar */}
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-navy-100 bg-white p-3 shadow-sm">
            <div className="flex flex-wrap items-center gap-2">
              <div className="flex items-center gap-1.5">
                <label className="text-xs font-semibold text-navy-500">التاريخ:</label>
                <input
                  type="date"
                  value={selectedDate}
                  onChange={(e) => setSelectedDate(e.target.value)}
                  className="rounded-xl border border-navy-200 bg-white px-3 py-1.5 text-sm tabular-nums text-navy-800 outline-none"
                />
              </div>

              <div className="flex items-center gap-1 rounded-lg bg-slate-100 p-1" role="group" aria-label="نطاق العرض الزمني">
                {(
                  [
                    ["day", "اليوم"],
                    ["week", "آخر 7 أيام"],
                    ["month", "الشهر"],
                  ] as const
                ).map(([mode, label]) => (
                  <button
                    key={mode}
                    type="button"
                    onClick={() => setRangeMode(mode)}
                    className={`rounded-md px-2.5 py-1 text-xs font-semibold whitespace-nowrap shrink-0 transition-colors ${
                      rangeMode === mode ? "bg-white text-navy-900 shadow-xs" : "text-navy-600 hover:text-navy-900"
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>

              <div className="flex items-center gap-1.5">
                <label className="text-xs font-semibold text-navy-500">الموظف:</label>
                <select
                  value={selectedStaff}
                  onChange={(e) => setSelectedStaff(e.target.value)}
                  className="rounded-xl border border-navy-200 bg-white px-3 py-1.5 text-sm text-navy-800 outline-none"
                >
                  <option value="">جميع الطاقم</option>
                  {staffOptions.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.fullName}
                    </option>
                  ))}
                </select>
              </div>

              <div className="flex items-center gap-1.5">
                <label className="text-xs font-semibold text-navy-500">الحالة:</label>
                <select
                  value={statusFilter}
                  onChange={(e) => setStatusFilter(e.target.value)}
                  className="rounded-xl border border-navy-200 bg-white px-3 py-1.5 text-sm text-navy-800 outline-none"
                >
                  <option value="">جميع الحالات</option>
                  {Object.entries(HR_ATTENDANCE_STATUS_LABELS).map(([k, label]) => (
                    <option key={k} value={k}>
                      {label}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <input
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="بحث باسم الموظف..."
              aria-label="بحث في سجلات الحضور"
              className="min-w-[180px] rounded-xl border border-navy-200 bg-white px-3 py-1.5 text-sm text-navy-800 outline-none"
            />
          </div>

          {error && (
            <div role="alert" className="rounded-xl border border-rose-200 bg-rose-50 p-3 text-sm text-rose-700">
              {error}
            </div>
          )}

          {loading ? (
            <div className="py-12 text-center text-sm text-navy-500">جاري تحميل سجلات الحضور...</div>
          ) : filteredRecords.length === 0 ? (
            <div className="rounded-2xl border border-navy-100 bg-white p-8 text-center text-navy-500">
              لا توجد سجلات حضور مسجلة لهذا النطاق.
            </div>
          ) : (
            <div className="overflow-x-auto rounded-2xl border border-navy-100 bg-white shadow-sm">
              <table className="w-full text-right text-sm">
                <thead className="border-b border-navy-100 bg-navy-50/60 text-xs font-semibold text-navy-600">
                  <tr>
                    <th className="px-4 py-3">الموظف</th>
                    {rangeMode !== "day" && <th className="px-4 py-3">التاريخ</th>}
                    <th className="px-4 py-3">الدخول</th>
                    <th className="px-4 py-3">الخروج</th>
                    <th className="px-4 py-3">ساعات العمل</th>
                    <th className="px-4 py-3">تأخير / إضافي</th>
                    <th className="px-4 py-3">الحالة</th>
                    {isAdmin && <th className="px-4 py-3 text-center">إجراءات</th>}
                  </tr>
                </thead>
                <tbody className="divide-y divide-navy-100">
                  {filteredRecords.map((r) => {
                    const isIncomplete = r.status === "incomplete";
                    const isLate = r.lateMinutes > 0;
                    const hoursWorked = (r.workMinutes / 60).toFixed(1);

                    return (
                      <tr key={r.id} className="transition hover:bg-navy-50/40">
                        <td className="px-4 py-3 font-semibold text-navy-900">
                          <div>{r.staffName || `موظف #${r.staffId}`}</div>
                          {r.staffJobTitle && <div className="text-xs text-navy-500">{r.staffJobTitle}</div>}
                        </td>
                        {rangeMode !== "day" && (
                          <td className="px-4 py-3 font-mono text-xs tabular-nums text-navy-600">{r.attendanceDate}</td>
                        )}
                        <td className="px-4 py-3 font-mono text-xs tabular-nums">
                          {r.checkInActual ? clinicClock(r.checkInActual) : "—"}
                        </td>
                        <td className="px-4 py-3 font-mono text-xs tabular-nums">
                          {r.checkOutActual ? clinicClock(r.checkOutActual) : "—"}
                        </td>
                        <td className="px-4 py-3 text-xs tabular-nums">
                          <span className="font-semibold text-navy-800">{hoursWorked}</span> ساعة
                        </td>
                        <td className="px-4 py-3 text-xs tabular-nums">
                          {isLate && <div className="text-amber-700">تأخير: {r.lateMinutes} د</div>}
                          {r.overtimeMinutes > 0 && (
                            <div className="text-emerald-700">إضافي: {r.overtimeMinutes} د</div>
                          )}
                          {!isLate && r.overtimeMinutes === 0 && <div className="text-navy-400">—</div>}
                        </td>
                        <td className="px-4 py-3">
                          <span
                            className={`text-xs font-semibold ${
                              r.status === "present"
                                ? "text-emerald-700"
                                : r.status === "late"
                                ? "text-amber-700"
                                : isIncomplete
                                ? "font-bold text-rose-700"
                                : r.status === "on_leave"
                                ? "text-blue-700"
                                : "text-navy-700"
                            }`}
                          >
                            {HR_ATTENDANCE_STATUS_LABELS[r.status] || r.status}
                          </span>
                        </td>
                        {isAdmin && (
                          <td className="px-4 py-3 text-center">
                            <div className="flex flex-wrap items-center justify-center gap-1.5">
                              {isIncomplete && !r.checkOutActual && (
                                <button
                                  type="button"
                                  disabled={submitting}
                                  onClick={() => void handleQuickCheckOut(r)}
                                  className="inline-flex items-center gap-1 rounded-lg border border-emerald-200 bg-emerald-50 px-2.5 py-1 text-xs font-semibold whitespace-nowrap shrink-0 text-emerald-800 hover:bg-emerald-100 disabled:opacity-50"
                                >
                                  <LogOut className="h-3 w-3 shrink-0" aria-hidden="true" />
                                  <span>تسجيل انصراف</span>
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() => openCorrectionForRecord(r)}
                                className="rounded-lg border border-navy-200 px-2.5 py-1 text-xs font-semibold whitespace-nowrap shrink-0 text-navy-700 hover:bg-navy-100"
                              >
                                طلب تصحيح
                              </button>
                            </div>
                          </td>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Corrections SubTab */}
      {subTab === "corrections" && (
        <div className="space-y-4">
          <div className="rounded-2xl border border-navy-100 bg-white p-4 shadow-sm">
            <h3 className="mb-3 text-sm font-bold text-navy-900">طلبات تعديل وتصحيح بصمات الحضور</h3>
            {decisionError && (
              <div role="alert" className="mb-3 rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs font-semibold text-rose-700">
                {decisionError}
              </div>
            )}
            {corrections.length === 0 ? (
              <div className="p-8 text-center text-xs text-navy-400">لا توجد طلبات تصحيح حالية.</div>
            ) : (
              <div className="divide-y divide-navy-100">
                {corrections.map((c) => {
                  const activeDecision = decidingCorrection?.id === c.id ? decidingCorrection : null;
                  return (
                    <div key={c.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
                      <div className="space-y-1">
                        <div className="flex items-center gap-2 text-xs">
                          <span className="text-sm font-semibold text-navy-900">{c.staffName || `موظف #${c.staffId}`}</span>
                          <span aria-hidden="true" className="text-navy-300">·</span>
                          <span
                            className={`font-semibold ${
                              c.status === "pending"
                                ? "text-amber-700"
                                : c.status === "approved"
                                ? "text-emerald-700"
                                : "text-rose-700"
                            }`}
                          >
                            {c.status === "pending" ? "قيد المراجعة" : c.status === "approved" ? "معتمد" : "مرفوض"}
                          </span>
                        </div>
                        <div className="text-xs text-navy-600">
                          السبب: <span className="font-medium text-navy-800">{c.reason}</span>
                        </div>
                        <div className="font-mono text-xs tabular-nums text-navy-500">
                          المطلوب: دخول (
                          {c.newCheckIn
                            ? `${clinicDateString(new Date(c.newCheckIn), CLINIC_ZONE_FALLBACK)} ${clinicClock(c.newCheckIn)}`
                            : "—"}
                          ) | خروج (
                          {c.newCheckOut
                            ? `${clinicDateString(new Date(c.newCheckOut), CLINIC_ZONE_FALLBACK)} ${clinicClock(c.newCheckOut)}`
                            : "—"}
                          )
                        </div>
                      </div>

                      {c.status === "pending" && !activeDecision && (
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            disabled={submitting}
                            onClick={() => void handleDecideCorrection(c.id, "approved")}
                            className="rounded-xl bg-emerald-700 px-3 py-1.5 text-xs font-semibold whitespace-nowrap shrink-0 text-white hover:bg-emerald-800 disabled:opacity-50"
                          >
                            اعتماد التصحيح
                          </button>
                          <button
                            type="button"
                            disabled={submitting}
                            onClick={() => void handleDecideCorrection(c.id, "rejected")}
                            className="rounded-xl bg-rose-600 px-3 py-1.5 text-xs font-semibold whitespace-nowrap shrink-0 text-white hover:bg-rose-700 disabled:opacity-50"
                          >
                            رفض
                          </button>
                        </div>
                      )}

                      {c.status === "pending" && activeDecision && (
                        <div className="w-full rounded-xl border border-navy-200 bg-slate-50 p-3 space-y-2">
                          <label className="block text-xs font-semibold text-navy-700">
                            {activeDecision.decision === "approved" ? "ملاحظة الاعتماد (اختياري)" : "سبب رفض التصحيح"}
                            <input
                              type="text"
                              value={activeDecision.reason}
                              onChange={(e) =>
                                setDecidingCorrection({ ...activeDecision, reason: e.target.value })
                              }
                              placeholder={
                                activeDecision.decision === "approved"
                                  ? "أضف ملاحظة إن وجدت..."
                                  : "اكتب سبب رفض الطلب..."
                              }
                              className="mt-1 w-full rounded-lg border border-navy-200 bg-white px-3 py-1.5 text-xs outline-none"
                            />
                          </label>
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              disabled={submitting}
                              onClick={() =>
                                void submitCorrectionDecision(
                                  activeDecision.id,
                                  activeDecision.decision,
                                  activeDecision.reason,
                                )
                              }
                              className={`rounded-lg px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50 ${
                                activeDecision.decision === "approved" ? "bg-emerald-700" : "bg-rose-600"
                              }`}
                            >
                              تأكيد القرار
                            </button>
                            <button
                              type="button"
                              disabled={submitting}
                              onClick={() => setDecidingCorrection(null)}
                              className="rounded-lg border border-navy-200 bg-white px-3 py-1.5 text-xs font-semibold text-navy-700"
                            >
                              تراجع
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Schedules SubTab */}
      {subTab === "schedules" && (
        <div className="space-y-4">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-bold text-navy-900">جداول العمل وأنماط الورديات</h3>
            {isAdmin && (
              <button
                type="button"
                onClick={() => {
                  setSchedStaffId(selectedStaff || "");
                  setScheduleFormError(null);
                  setScheduleModalOpen(true);
                }}
                className="inline-flex items-center gap-1.5 rounded-xl bg-navy-800 px-3 py-1.5 text-xs font-semibold whitespace-nowrap shrink-0 text-white hover:bg-navy-700"
              >
                <Plus className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>إنشاء جدول وردية</span>
              </button>
            )}
          </div>

          {schedules.length === 0 ? (
            <div className="rounded-2xl border border-navy-100 bg-white p-8 text-center text-xs text-navy-400">
              لا توجد جداول ورديات محفوظة بعد.
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {schedules.map((s) => (
                <div key={s.id} className="rounded-2xl border border-navy-100 bg-white p-4 shadow-sm">
                  <div className="flex items-center justify-between gap-2">
                    <h4 className="font-bold text-navy-900">{s.name}</h4>
                    {s.isActive && <span className="text-xs font-semibold text-blue-700">افتراضي</span>}
                  </div>
                  <div className="mt-2 text-xs text-navy-600">
                    نمط الوردية: <span className="font-medium text-navy-800">{s.scheduleType}</span>
                  </div>
                  <div className="mt-1 font-mono text-xs tabular-nums text-navy-700">
                    {s.shiftStartTime && s.shiftEndTime && (
                      <div>
                        الفترة: {s.shiftStartTime} → {s.shiftEndTime}
                      </div>
                    )}
                    {s.secondShiftStart && s.secondShiftEnd && (
                      <div>
                        المساء: {s.secondShiftStart} → {s.secondShiftEnd}
                      </div>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {isAdmin && (
        <div className="flex min-w-0 flex-wrap items-end gap-3 rounded-xl border border-navy-100 bg-white p-3">
          <label className="grid min-w-0 flex-1 gap-1 text-sm">
            جدول مؤرخ لموظف
            <select
              className="min-w-0 max-w-full rounded-xl border border-navy-200 px-3 py-2"
              value={historyStaffId}
              onChange={(event) => setHistoryStaffId(event.target.value)}
            >
              <option value="">اختر الموظف</option>
              {staffOptions.map((person) => (
                <option key={person.id} value={person.id}>
                  {person.fullName}
                </option>
              ))}
            </select>
          </label>
          {historyStaffId && (
            <HrHistoryLauncher
              key={historyStaffId}
              staffId={Number(historyStaffId)}
              label={staffOptions.find((person) => String(person.id) === historyStaffId)?.fullName ?? historyStaffId}
              kind="schedule"
            />
          )}
          <p className="w-full text-xs text-navy-500">
            نسخ الموظف المؤرخة تحفظ قيمًا مستقلة عن أسماء القوالب؛ لا تغيّر البصمات أو الجداول المستخدمة سابقًا.
          </p>
        </div>
      )}

      {/* Manual Punch Modal */}
      {punchModalOpen && (
        <Modal alignTop onClose={() => setPunchModalOpen(false)}>
          <form onSubmit={handlePunch} className="mx-auto w-full min-w-0 max-w-3xl rounded-2xl border border-navy-100 bg-white p-4 shadow-raised sm:p-5 [overflow-wrap:anywhere] [&_div]:min-w-0 [&_fieldset]:min-w-0 [&_input]:min-w-0 [&_select]:min-w-0 [&_textarea]:min-w-0 space-y-3">
            <h3 className="text-base font-bold text-navy-900">تسجيل بصمة يدوية</h3>
            {punchError && (
              <p role="alert" className="rounded-lg border border-rose-200 bg-rose-50 p-2.5 text-xs font-semibold text-rose-700">
                {punchError}
              </p>
            )}
            <div>
              <label className="mb-1 block text-xs font-semibold text-navy-700">الموظف *</label>
              <select
                required
                value={punchStaffId}
                onChange={(e) => setPunchStaffId(e.target.value)}
                className="w-full rounded-xl border border-navy-200 p-2.5 text-sm outline-none"
              >
                <option value="">اختر الموظف...</option>
                {staffOptions.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.fullName}
                  </option>
                ))}
              </select>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="mb-1 block text-xs font-semibold text-navy-700">نوع البصمة *</label>
                <select
                  value={punchType}
                  onChange={(e) => setPunchType(e.target.value as "check_in" | "check_out")}
                  className="w-full rounded-xl border border-navy-200 p-2.5 text-sm outline-none"
                >
                  <option value="check_in">تسجيل حضور (دخول)</option>
                  <option value="check_out">تسجيل انصراف (خروج)</option>
                </select>
              </div>
              <div>
                <label className="mb-1 block text-xs font-semibold text-navy-700">الوقت</label>
                <input
                  type="time"
                  value={punchTime}
                  onChange={(e) => setPunchTime(e.target.value)}
                  className="w-full rounded-xl border border-navy-200 p-2.5 text-sm outline-none"
                />
              </div>
            </div>
            <div>
              <label className="mb-1 block text-xs font-semibold text-navy-700">ملاحظة</label>
              <input
                type="text"
                value={punchNote}
                onChange={(e) => setPunchNote(e.target.value)}
                placeholder="مثلاً: تعطل جهاز البصمة / إذن مسبق"
                className="w-full rounded-xl border border-navy-200 p-2.5 text-sm outline-none"
              />
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setPunchModalOpen(false)}
                className="rounded-xl border border-navy-200 px-3 py-1.5 text-xs font-semibold text-navy-700"
              >
                إلغاء
              </button>
              <button
                type="submit"
                disabled={submitting}
                className="rounded-xl bg-navy-800 px-4 py-1.5 text-xs font-semibold text-white"
              >
                {submitting ? "جاري التسجيل..." : "تسجيل البصمة"}
              </button>
            </div>
          </form>
        </Modal>
      )}

      {/* Request Correction Modal */}
      {correctionModalOpen && selectedRecordForCorrection && (
        <Modal alignTop onClose={() => setCorrectionModalOpen(false)}>
          <form onSubmit={handleRequestCorrection} className="mx-auto w-full min-w-0 max-w-3xl rounded-2xl border border-navy-100 bg-white p-4 shadow-raised sm:p-5 [overflow-wrap:anywhere] [&_div]:min-w-0 [&_fieldset]:min-w-0 [&_input]:min-w-0 [&_select]:min-w-0 [&_textarea]:min-w-0 space-y-3">
            <h3 className="text-base font-bold text-navy-900">طلب تصحيح بصمة الحضور</h3>
            {correctionFormError && (
              <p role="alert" className="rounded-lg border border-rose-200 bg-rose-50 p-2.5 text-xs font-semibold text-rose-700">
                {correctionFormError}
              </p>
            )}
            <div className="rounded-xl bg-navy-50/50 p-2.5 text-xs text-navy-700">
              الموظف: <span className="font-semibold">{selectedRecordForCorrection.staffName}</span> | التاريخ:{" "}
              <span className="font-semibold tabular-nums">{selectedRecordForCorrection.attendanceDate}</span>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label htmlFor="correction-in-date" className="mb-1 block text-xs font-semibold text-navy-700">تاريخ الدخول الصحيح</label>
                <input id="correction-in-date" type="date" required value={reqCheckInDate} onChange={(e) => setReqCheckInDate(e.target.value)} className="mb-2 w-full rounded-xl border border-navy-200 p-2.5 text-sm outline-none" />
                <label htmlFor="correction-in-time" className="mb-1 block text-xs font-semibold text-navy-700">وقت الدخول الصحيح</label>
                <input
                  id="correction-in-time"
                  type="time"
                  value={reqCheckIn}
                  onChange={(e) => setReqCheckIn(e.target.value)}
                  className="w-full rounded-xl border border-navy-200 p-2.5 text-sm outline-none"
                />
              </div>
              <div>
                <label htmlFor="correction-out-date" className="mb-1 block text-xs font-semibold text-navy-700">تاريخ الخروج الصحيح</label>
                <input id="correction-out-date" type="date" required value={reqCheckOutDate} onChange={(e) => setReqCheckOutDate(e.target.value)} className="mb-2 w-full rounded-xl border border-navy-200 p-2.5 text-sm outline-none" />
                <label htmlFor="correction-out-time" className="mb-1 block text-xs font-semibold text-navy-700">وقت الخروج الصحيح</label>
                <input
                  id="correction-out-time"
                  type="time"
                  value={reqCheckOut}
                  onChange={(e) => setReqCheckOut(e.target.value)}
                  className="w-full rounded-xl border border-navy-200 p-2.5 text-sm outline-none"
                />
              </div>
            </div>
            <div>
              <label className="mb-1 block text-xs font-semibold text-navy-700">سبب التصحيح *</label>
              <textarea
                required
                rows={3}
                value={reqReason}
                onChange={(e) => setReqReason(e.target.value)}
                placeholder="اكتب مبرر التصحيح للمدير..."
                className="w-full rounded-xl border border-navy-200 p-2.5 text-sm outline-none"
              />
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setCorrectionModalOpen(false)}
                className="rounded-xl border border-navy-200 px-3 py-1.5 text-xs font-semibold text-navy-700"
              >
                إلغاء
              </button>
              <button
                type="submit"
                disabled={submitting}
                className="rounded-xl bg-navy-800 px-4 py-1.5 text-xs font-semibold text-white"
              >
                {submitting ? "جاري الرفع..." : "رفع طلب التصحيح"}
              </button>
            </div>
          </form>
        </Modal>
      )}

      {/* Create Schedule Modal */}
      {scheduleModalOpen && (
        <Modal alignTop onClose={() => setScheduleModalOpen(false)}>
          <form onSubmit={handleCreateSchedule} className="mx-auto w-full min-w-0 max-w-3xl rounded-2xl border border-navy-100 bg-white p-4 shadow-raised sm:p-5 [overflow-wrap:anywhere] [&_div]:min-w-0 [&_fieldset]:min-w-0 [&_input]:min-w-0 [&_select]:min-w-0 [&_textarea]:min-w-0 space-y-3">
            <h3 className="text-base font-bold text-navy-900">إنشاء جدول عمل وردية</h3>
            {scheduleFormError && (
              <p role="alert" className="rounded-lg border border-rose-200 bg-rose-50 p-2.5 text-xs font-semibold text-rose-700">
                {scheduleFormError}
              </p>
            )}
            {selectedStaff ? (
              <div className="rounded-xl bg-navy-50/50 p-2.5 text-xs text-navy-700">
                الموظف: <span className="font-semibold">{staffOptions.find((s) => String(s.id) === selectedStaff)?.fullName ?? `#${selectedStaff}`}</span>
              </div>
            ) : (
              <div>
                <label className="mb-1 block text-xs font-semibold text-navy-700">الموظف المعني بالجدول *</label>
                <select
                  required
                  value={schedStaffId}
                  onChange={(e) => setSchedStaffId(e.target.value)}
                  className="w-full rounded-xl border border-navy-200 bg-white p-2.5 text-sm outline-none"
                >
                  <option value="">اختر الموظف...</option>
                  {staffOptions.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.fullName}
                    </option>
                  ))}
                </select>
              </div>
            )}
            <div>
              <label className="mb-1 block text-xs font-semibold text-navy-700">مسمى الجدول *</label>
              <input
                required
                type="text"
                value={schedName}
                onChange={(e) => setSchedName(e.target.value)}
                placeholder="مثلاً: وردية صباحية للتمريض أو دوام الأطباء"
                className="w-full rounded-xl border border-navy-200 p-2.5 text-sm outline-none"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-semibold text-navy-700">نمط الوردية</label>
              <select
                value={schedPattern}
                onChange={(e) => setSchedPattern(e.target.value)}
                className="w-full rounded-xl border border-navy-200 bg-white p-2.5 text-sm outline-none"
              >
                <option value="morning">وردية صباحية</option>
                <option value="evening">وردية مسائية</option>
                <option value="split">فترتان (صباح ومساء)</option>
                <option value="night">وردية ليلية</option>
              </select>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="mb-1 block text-xs font-semibold text-navy-700">بداية الدوام</label>
                <input
                  type="time"
                  value={schedStart}
                  onChange={(e) => setSchedStart(e.target.value)}
                  className="w-full rounded-xl border border-navy-200 p-2.5 text-sm outline-none"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-semibold text-navy-700">نهاية الدوام</label>
                <input
                  type="time"
                  value={schedEnd}
                  onChange={(e) => setSchedEnd(e.target.value)}
                  className="w-full rounded-xl border border-navy-200 p-2.5 text-sm outline-none"
                />
              </div>
            </div>
            {schedPattern === "split" && (
              <div className="grid grid-cols-2 gap-3">
                <label className="text-xs font-semibold text-navy-700">
                  بداية الفترة الثانية
                  <input
                    type="time"
                    required
                    value={schedSecondStart}
                    onChange={(e) => setSchedSecondStart(e.target.value)}
                    className="mt-1 w-full rounded-xl border border-navy-200 p-2.5 text-sm"
                  />
                </label>
                <label className="text-xs font-semibold text-navy-700">
                  نهاية الفترة الثانية
                  <input
                    type="time"
                    required
                    value={schedSecondEnd}
                    onChange={(e) => setSchedSecondEnd(e.target.value)}
                    className="mt-1 w-full rounded-xl border border-navy-200 p-2.5 text-sm"
                  />
                </label>
              </div>
            )}
            <fieldset>
              <legend className="mb-2 text-xs font-semibold text-navy-700">أيام العمل لهذا الجدول</legend>
              <div className="flex flex-wrap gap-3">
                {["الأحد", "الاثنين", "الثلاثاء", "الأربعاء", "الخميس", "الجمعة", "السبت"].map((day, index) => (
                  <label key={day} className="flex items-center gap-1 text-xs">
                    <input
                      type="checkbox"
                      checked={schedDays.includes(index)}
                      onChange={(e) =>
                        setSchedDays((days) => (e.target.checked ? [...days, index] : days.filter((d) => d !== index)))
                      }
                    />
                    {day}
                  </label>
                ))}
              </div>
            </fieldset>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setScheduleModalOpen(false)}
                className="rounded-xl border border-navy-200 px-3 py-1.5 text-xs font-semibold text-navy-700"
              >
                إلغاء
              </button>
              <button
                type="submit"
                disabled={submitting}
                className="rounded-xl bg-navy-800 px-4 py-1.5 text-xs font-semibold text-white"
              >
                {submitting ? "جاري الحفظ..." : "حفظ جدول العمل"}
              </button>
            </div>
          </form>
        </Modal>
      )}
    </section>
  );
}
