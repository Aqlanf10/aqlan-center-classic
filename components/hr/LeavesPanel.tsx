"use client";

import { quotedCsvCell } from "@/lib/csv";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Download, Plus } from "lucide-react";
import { useHrStaffSelection } from "./HrNavigation";
import { useSession } from "@/components/SessionProvider";
import { Modal } from "@/components/Modal";
import { CLINIC_ZONE_FALLBACK } from "@/lib/clinicZone";
import { clinicDateString } from "@/lib/schedule";
import { promptTopLevelOrInline } from "@/lib/hr-inline-dialog";
import {
  HR_LEAVE_STATUS_LABELS,
} from "@/lib/hr-contracts-attendance-shared";

type LeaveRequestItem = import("@/lib/hr-contracts-attendance-shared").HrLeaveRequestView;
type LeaveBalanceItem = import("@/lib/hr-contracts-attendance-shared").HrLeaveBalanceView;
interface LeaveTypeItem {
  id: number;
  nameAr: string;
  code: string;
  isPaid: boolean;
  defaultDaysPerYear: number;
  requiresAttachment?: boolean;
}

interface StaffOption {
  id: number;
  fullName: string;
  jobTitle?: string;
}

function leaveReferenceLabel(value: unknown): string {
  const invalid = "مرجع قديم يحتاج مراجعة (غير صالح)";
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalid;
  const { id, name } = value as Record<string, unknown>;
  if (
    typeof id !== "string" ||
    !id.trim() ||
    id.length > 200 ||
    typeof name !== "string" ||
    !name.trim() ||
    name.length > 200
  ) {
    return invalid;
  }
  return `${name} (${id})`;
}

function inclusiveDaysBetween(start: string, end: string): number | null {
  if (!start || !end) return null;
  const [sy, sm, sd] = start.split("-").map(Number);
  const [ey, em, ed] = end.split("-").map(Number);
  if (!sy || !sm || !sd || !ey || !em || !ed) return null;
  const s = Date.UTC(sy, sm - 1, sd);
  const e = Date.UTC(ey, em - 1, ed);
  if (e < s) return null;
  return Math.round((e - s) / 86_400_000) + 1;
}

export function HrLeavesPanel(props: { isAdmin?: boolean }) {
  const session = useSession();
  // A new signed owner gets a new view, including forms, selections and readers.
  return <HrLeavesView key={session ? `${session.username}\u0000${session.role}` : "signed-out"} {...props} />;
}

function HrLeavesView({ isAdmin = false }: { isAdmin?: boolean }) {
  const [requests, setRequests] = useState<LeaveRequestItem[]>([]);
  const [leaveTypes, setLeaveTypes] = useState<LeaveTypeItem[]>([]);
  const [staffOptions, setStaffOptions] = useState<StaffOption[]>([]);
  const [balances, setBalances] = useState<LeaveBalanceItem[]>([]);
  const [selectedStaffForBalance, setSelectedStaffForBalance] = useHrStaffSelection();
  const [statusFilter, setStatusFilter] = useState<string>("");
  const [searchQuery, setSearchQuery] = useState<string>("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [balanceError, setBalanceError] = useState<string | null>(null);
  const [balancesLoading, setBalancesLoading] = useState(false);

  const alive = useRef(true);
  const leavesGeneration = useRef(0);
  const balancesGeneration = useRef(0);
  const balanceSelection = useRef(selectedStaffForBalance);
  const filterSelection = useRef("");
  const decisionInFlight = useRef(false);

  useLayoutEffect(() => {
    balanceSelection.current = selectedStaffForBalance;
    leavesGeneration.current++;
    balancesGeneration.current++;
    setRequests([]);
    setBalances([]);
    setLoading(true);
  }, [selectedStaffForBalance]);

  useLayoutEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      leavesGeneration.current++;
      balancesGeneration.current++;
    };
  }, []);

  // Modals
  const [requestModalOpen, setRequestModalOpen] = useState(false);
  const [adjustModalOpen, setAdjustModalOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  // New Request Form
  const [reqStaffId, setReqStaffId] = useState("");
  const [reqTypeId, setReqTypeId] = useState("");
  const [reqStartDate, setReqStartDate] = useState(() => clinicDateString(new Date(), CLINIC_ZONE_FALLBACK));
  const [reqEndDate, setReqEndDate] = useState(() => clinicDateString(new Date(), CLINIC_ZONE_FALLBACK));
  const [reqReason, setReqReason] = useState("");
  const [reqAttachmentRef, setReqAttachmentRef] = useState("");
  const [requestFormError, setRequestFormError] = useState<string | null>(null);

  // Balance Adjust Form
  const [adjStaffId, setAdjStaffId] = useState("");
  const [adjTypeId, setAdjTypeId] = useState("");
  const [adjDays, setAdjDays] = useState("");
  const [adjReason, setAdjReason] = useState("تخصيص رصيد سنوي");
  const [adjustFormError, setAdjustFormError] = useState<string | null>(null);

  // Inline decision state (for embedded preview frames)
  const [pendingDecision, setPendingDecision] = useState<{
    id: number;
    status: "approved" | "rejected" | "cancelled";
    notes: string;
  } | null>(null);

  const loadLeaves = useCallback(async () => {
    if (
      !alive.current ||
      statusFilter !== filterSelection.current ||
      selectedStaffForBalance !== balanceSelection.current
    ) {
      return;
    }
    const generation = ++leavesGeneration.current;
    const current = () =>
      alive.current &&
      generation === leavesGeneration.current &&
      statusFilter === filterSelection.current &&
      selectedStaffForBalance === balanceSelection.current;
    setLoading(true);
    setRequests([]);
    setError(null);
    try {
      const params = new URLSearchParams();
      if (statusFilter) params.set("status", statusFilter);
      if (selectedStaffForBalance) params.set("staffId", selectedStaffForBalance);
      params.set("types", "true");

      const res = await fetch(`/api/hr/leaves?${params.toString()}`, { cache: "no-store" });
      if (!res.ok) throw new Error("تعذّر تحميل طلبات الإجازات.");
      const data = await res.json();
      if (!current()) return;
      if (!Array.isArray(data.requests) || !Array.isArray(data.types) || !Array.isArray(data.staff)) {
        throw new Error("تعذّر التحقق من بيانات الإجازات.");
      }
      setRequests(data.requests || []);
      setLeaveTypes(data.types || []);
      setStaffOptions(data.staff || []);
      setError(null);
    } catch (err: any) {
      if (current()) {
        setRequests([]);
        setLeaveTypes([]);
        setStaffOptions([]);
        setError(err?.message || "حدث خطأ أثناء تحميل الإجازات.");
      }
    } finally {
      if (current()) setLoading(false);
    }
  }, [statusFilter, selectedStaffForBalance]);

  const loadBalances = useCallback(async (staffId: string) => {
    if (!alive.current || staffId !== balanceSelection.current) return;
    const generation = ++balancesGeneration.current;
    const current = () =>
      alive.current && generation === balancesGeneration.current && staffId === balanceSelection.current;
    setBalances([]);
    setBalanceError(null);
    setBalancesLoading(Boolean(staffId));
    if (!staffId) return;
    try {
      const res = await fetch(`/api/hr/leaves/balances?staffId=${staffId}`, { cache: "no-store" });
      if (!res.ok) throw new Error("تعذّر تحميل رصيد الموظف المختار.");
      const data = await res.json();
      if (!Array.isArray(data) || data.some((row) => String(row.staffId) !== staffId)) {
        throw new Error("تعذّر التحقق من رصيد الموظف المختار.");
      }
      if (current()) setBalances(data);
    } catch {
      if (current()) {
        setBalances([]);
        setBalanceError("تعذّر تحميل رصيد الموظف المختار.");
      }
    } finally {
      if (current()) setBalancesLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadLeaves();
    return () => {
      leavesGeneration.current++;
    };
  }, [loadLeaves]);

  useEffect(() => {
    void loadBalances(selectedStaffForBalance);
    return () => {
      balancesGeneration.current++;
    };
  }, [selectedStaffForBalance, loadBalances]);

  const handleCreateRequest = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!alive.current) return;
    if (!reqStaffId || !reqTypeId || !reqStartDate || !reqEndDate || !reqReason) {
      setRequestFormError("يرجى ملء جميع الحقول الإلزامية.");
      return;
    }
    setSubmitting(true);
    setRequestFormError(null);
    try {
      const res = await fetch("/api/hr/leaves", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          staffId: reqStaffId,
          leaveTypeCode: reqTypeId,
          startDate: reqStartDate,
          endDate: reqEndDate,
          reason: reqReason,
          attachmentRefs: reqAttachmentRef.trim()
            ? [{ id: reqAttachmentRef.trim(), name: "مستند مقدم للمراجعة — " + reqAttachmentRef.trim() }]
            : [],
        }),
      });

      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.message || "تعذّر رفع طلب الإجازة.");
      }

      if (!alive.current) return;
      setRequestModalOpen(false);
      setReqReason("");
      setReqAttachmentRef("");
      setRequestFormError(null);
      setActionNotice("تم إرسال طلب الإجازة بنجاح.");
      void loadLeaves();
      if (selectedStaffForBalance === reqStaffId) {
        void loadBalances(reqStaffId);
      }
    } catch (err: any) {
      if (alive.current) setRequestFormError(err.message || "حدث خطأ أثناء رفع الطلب.");
    } finally {
      if (alive.current) setSubmitting(false);
    }
  };

  const submitLeaveDecision = async (
    id: number,
    status: "approved" | "rejected" | "cancelled",
    notes: string,
  ) => {
    if (!alive.current || !isAdmin || decisionInFlight.current) return;
    decisionInFlight.current = true;
    setSubmitting(true);
    setActionError(null);
    try {
      const res = await fetch(`/api/hr/leaves/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          status,
          decisionNotes: notes,
        }),
      });

      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.message || "تعذّر تنفيذ القرار.");
      }

      if (!alive.current) return;
      setPendingDecision(null);
      setActionError(null);
      setActionNotice(
        status === "approved"
          ? "تم اعتماد طلب الإجازة وتحديث الرصيد."
          : status === "cancelled"
          ? "تم إلغاء الإجازة واسترجاع الرصيد."
          : "تم رفض طلب الإجازة.",
      );
      void loadLeaves();
      if (selectedStaffForBalance) {
        void loadBalances(selectedStaffForBalance);
      }
    } catch (err: any) {
      if (alive.current) setActionError(err.message || "حدث خطأ أثناء معالجة القرار.");
    } finally {
      decisionInFlight.current = false;
      if (alive.current) setSubmitting(false);
    }
  };

  const handleDecideRequest = async (id: number, status: "approved" | "rejected" | "cancelled") => {
    if (!alive.current || !isAdmin || decisionInFlight.current) return;
    setActionError(null);
    const promptResult = promptTopLevelOrInline(
      status === "approved"
        ? "ملاحظة الاعتماد (اختياري):"
        : status === "cancelled"
        ? "سبب إلغاء الإجازة:"
        : "سبب رفض الإجازة:",
    );
    if (promptResult === "inline") {
      setPendingDecision({ id, status, notes: "" });
      return;
    }
    if (promptResult === null || !alive.current) return;
    await submitLeaveDecision(id, status, promptResult);
  };

  const handleAdjustBalance = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!alive.current || !isAdmin) return;
    if (!adjStaffId || !adjTypeId) return;
    const allocatedDays = Number(adjDays);
    if (!adjDays.trim() || !Number.isFinite(allocatedDays) || allocatedDays < 0 || allocatedDays > 366) {
      setAdjustFormError("أدخل عدد أيام صالحًا بين 0 و366.");
      return;
    }
    setSubmitting(true);
    setAdjustFormError(null);
    try {
      const res = await fetch("/api/hr/leaves/balances", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          staffId: adjStaffId,
          leaveTypeId: adjTypeId,
          allocatedDays,
          reason: adjReason,
        }),
      });

      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.message || "تعذّر تعديل الرصيد.");
      }

      if (!alive.current) return;
      setAdjustModalOpen(false);
      setAdjustFormError(null);
      setActionNotice("تم تحديث رصيد الإجازة بنجاح.");
      if (selectedStaffForBalance === adjStaffId) {
        void loadBalances(adjStaffId);
      }
    } catch (err: any) {
      if (alive.current) setAdjustFormError(err.message || "حدث خطأ أثناء تعديل الرصيد.");
    } finally {
      if (alive.current) setSubmitting(false);
    }
  };

  const filteredRequests = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return requests;
    return requests.filter(
      (r) =>
        (r.staffName || "").toLowerCase().includes(q) ||
        (r.leaveTypeName || "").toLowerCase().includes(q) ||
        (r.reason || "").toLowerCase().includes(q),
    );
  }, [requests, searchQuery]);

  const kpi = useMemo(() => {
    let pending = 0;
    let approved = 0;
    let rejectedOrCancelled = 0;
    let totalDays = 0;
    for (const r of filteredRequests) {
      if (r.status === "pending") pending++;
      else if (r.status === "approved") approved++;
      else rejectedOrCancelled++;
      if (r.status === "approved" || r.status === "pending") {
        totalDays += Number(r.daysCount) || 0;
      }
    }
    return { pending, approved, rejectedOrCancelled, totalDays };
  }, [filteredRequests]);

  const previewDays = inclusiveDaysBetween(reqStartDate, reqEndDate);

  const exportLeavesCsv = () => {
    if (filteredRequests.length === 0) return;
    const headers = ["الموظف", "نوع الإجازة", "من تاريخ", "إلى تاريخ", "الأيام", "السبب", "الحالة"];
    const rows = filteredRequests.map((r) => [
      r.staffName || `موظف #${r.staffId}`,
      r.leaveTypeName || "إجازة",
      r.startDate,
      r.endDate,
      String(r.daysCount),
      r.reason,
      HR_LEAVE_STATUS_LABELS[r.status] || r.status,
    ]);
    const csv = "\uFEFF" + [headers, ...rows].map((row) => row.map(quotedCsvCell).join(",")).join("\n");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `hr-leaves-${clinicDateString(new Date(), CLINIC_ZONE_FALLBACK)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <section aria-label="إدارة الإجازات والأرصدة" className="space-y-4">
      {/* Top action & balance selector (Note: selectedStaffForBalance MUST stay first <select> in DOM) */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <label className="text-xs font-semibold text-navy-600">عرض رصيد الموظف:</label>
          <select
            value={selectedStaffForBalance}
            aria-label="عرض رصيد الموظف"
            onChange={(e) => {
              balanceSelection.current = e.target.value;
              balancesGeneration.current++;
              setBalances([]);
              setBalanceError(null);
              setBalancesLoading(Boolean(e.target.value));
              setSelectedStaffForBalance(e.target.value);
            }}
            className="rounded-xl border border-navy-200 bg-white px-3 py-2 text-sm text-navy-800 outline-none"
          >
            <option value="">اختر الموظف لعرض أرصدته...</option>
            {staffOptions.map((s) => (
              <option key={s.id} value={s.id}>
                {s.fullName}
              </option>
            ))}
          </select>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {filteredRequests.length > 0 && (
            <button
              type="button"
              onClick={exportLeavesCsv}
              className="inline-flex items-center gap-1.5 rounded-xl border border-navy-200 bg-white px-3 py-2 text-xs font-semibold whitespace-nowrap shrink-0 text-navy-700 hover:bg-navy-50"
            >
              <Download className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>تصدير CSV</span>
            </button>
          )}
          {isAdmin && (
            <button
              type="button"
              onClick={() => {
                setAdjStaffId(selectedStaffForBalance || "");
                setAdjustFormError(null);
                setAdjustModalOpen(true);
              }}
              className="rounded-xl border border-navy-200 bg-white px-3 py-2 text-xs font-semibold whitespace-nowrap shrink-0 text-navy-800 hover:bg-navy-50"
            >
              تعديل رصيد
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              setReqStaffId(selectedStaffForBalance || "");
              setRequestFormError(null);
              setRequestModalOpen(true);
            }}
            className="flex items-center gap-2 rounded-xl bg-navy-800 px-4 py-2 text-sm font-semibold whitespace-nowrap shrink-0 text-white shadow-sm hover:bg-navy-700"
          >
            <Plus className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>تقديم طلب إجازة</span>
          </button>
        </div>
      </div>

      {actionNotice && (
        <div role="status" className="flex items-center justify-between gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs font-semibold text-emerald-800">
          <span>{actionNotice}</span>
          <button type="button" onClick={() => setActionNotice(null)} className="text-emerald-700 underline">
            إخفاء
          </button>
        </div>
      )}

      {actionError && (
        <div role="alert" className="rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs font-semibold text-rose-700">
          {actionError}
        </div>
      )}

      {/* Balance Cards */}
      {balancesLoading && <p role="status" className="text-sm text-navy-500">جارٍ تحميل رصيد الموظف المختار…</p>}
      {balanceError && <p role="alert" className="text-sm text-rose-700">{balanceError}</p>}
      {selectedStaffForBalance && balances.length > 0 && (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          {balances.map((b) => (
            <div key={b.id} className="rounded-2xl border border-navy-100 bg-white p-3 shadow-sm">
              <div className="text-xs font-semibold text-navy-500">{b.leaveTypeName}</div>
              <div className="mt-1 flex items-baseline justify-between gap-2 tabular-nums">
                <span className="text-xl font-bold text-navy-900">{b.availableDays} يوم</span>
                <span className="text-xs text-navy-400">
                  مستخدم: {b.usedDays} / {b.allocatedDays}
                </span>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* KPI Strip */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <div className="rounded-xl border border-navy-100 bg-white p-3">
          <div className="text-xs font-semibold text-navy-500">طلبات قيد المراجعة</div>
          <div className="mt-1 text-xl font-bold tabular-nums text-amber-700">{kpi.pending}</div>
        </div>
        <div className="rounded-xl border border-navy-100 bg-white p-3">
          <div className="text-xs font-semibold text-navy-500">إجازات معتمدة</div>
          <div className="mt-1 text-xl font-bold tabular-nums text-emerald-700">{kpi.approved}</div>
        </div>
        <div className="rounded-xl border border-navy-100 bg-white p-3">
          <div className="text-xs font-semibold text-navy-500">مرفوضة / ملغاة</div>
          <div className="mt-1 text-xl font-bold tabular-nums text-navy-700">{kpi.rejectedOrCancelled}</div>
        </div>
        <div className="rounded-xl border border-navy-100 bg-white p-3">
          <div className="text-xs font-semibold text-navy-500">إجمالي الأيام (معتمدة/معلقة)</div>
          <div className="mt-1 text-xl font-bold tabular-nums text-navy-900">{kpi.totalDays} يوم</div>
        </div>
      </div>

      {/* Filter bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-navy-100 bg-white p-3 shadow-sm">
        <select
          value={statusFilter}
          aria-label="حالة طلب الإجازة"
          onChange={(e) => {
            filterSelection.current = e.target.value;
            leavesGeneration.current++;
            setRequests([]);
            setLoading(true);
            setStatusFilter(e.target.value);
          }}
          className="rounded-xl border border-navy-200 bg-white px-3 py-1.5 text-sm text-navy-800 outline-none"
        >
          <option value="">جميع الحالات</option>
          {Object.entries(HR_LEAVE_STATUS_LABELS).map(([k, label]) => (
            <option key={k} value={k}>
              {label}
            </option>
          ))}
        </select>

        <input
          type="search"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          placeholder="بحث باسم الموظف أو نوع الإجازة..."
          aria-label="بحث في طلبات الإجازات"
          className="min-w-[200px] rounded-xl border border-navy-200 bg-white px-3 py-1.5 text-sm text-navy-800 outline-none"
        />
      </div>

      {error && (
        <div role="alert" className="rounded-xl border border-rose-200 bg-rose-50 p-3 text-sm text-rose-700">
          {error}
        </div>
      )}

      {/* Requests table */}
      {loading ? (
        <div className="py-12 text-center text-sm text-navy-500">جاري تحميل طلبات الإجازات...</div>
      ) : filteredRequests.length === 0 ? (
        <div className="rounded-2xl border border-navy-100 bg-white p-8 text-center text-navy-500">
          لا توجد طلبات إجازة مسجلة.
        </div>
      ) : (
        <div className="overflow-x-auto rounded-2xl border border-navy-100 bg-white shadow-sm">
          <table className="w-full text-right text-sm">
            <thead className="border-b border-navy-100 bg-navy-50/60 text-xs font-semibold text-navy-600">
              <tr>
                <th className="px-4 py-3">الموظف</th>
                <th className="px-4 py-3">نوع الإجازة</th>
                <th className="px-4 py-3">الفترة (من - إلى)</th>
                <th className="px-4 py-3">الأيام</th>
                <th className="px-4 py-3">السبب</th>
                <th className="px-4 py-3">الحالة</th>
                <th className="px-4 py-3 text-center">إجراءات</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-navy-100">
              {filteredRequests.map((r) => {
                const activeDecision = pendingDecision?.id === r.id ? pendingDecision : null;
                return (
                  <tr key={r.id} className="transition hover:bg-navy-50/40">
                    <td className="px-4 py-3 font-semibold text-navy-900">
                      <div>{r.staffName || `موظف #${r.staffId}`}</div>
                      {r.staffJobTitle && <div className="text-xs text-navy-500">{r.staffJobTitle}</div>}
                    </td>
                    <td className="px-4 py-3 text-xs font-semibold text-navy-700">
                      {r.leaveTypeName || "إجازة"}
                    </td>
                    <td className="px-4 py-3 font-mono text-xs tabular-nums">
                      <div>من: {r.startDate}</div>
                      <div className="text-navy-500">إلى: {r.endDate}</div>
                    </td>
                    <td className="px-4 py-3 font-semibold tabular-nums text-navy-800">{r.daysCount} يوم</td>
                    <td className="px-4 py-3 text-xs text-navy-700 max-w-xs">
                      {r.reason}
                      {r.attachmentRefs?.length > 0 && (
                        <ul aria-label="مراجع مستندات مقدمة للمراجعة" className="mt-1 text-navy-500">
                          {r.attachmentRefs.map((ref, index) => (
                            <li key={index}>{leaveReferenceLabel(ref)}</li>
                          ))}
                        </ul>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      <span
                        className={`text-xs font-semibold ${
                          r.status === "approved"
                            ? "text-emerald-700"
                            : r.status === "pending"
                            ? "text-amber-700"
                            : r.status === "rejected"
                            ? "text-rose-700"
                            : "text-navy-700"
                        }`}
                      >
                        {HR_LEAVE_STATUS_LABELS[r.status] || r.status}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-center">
                      {activeDecision ? (
                        <div className="mx-auto max-w-xs space-y-2 rounded-xl border border-navy-200 bg-slate-50 p-2.5 text-right">
                          <label className="block text-xs font-semibold text-navy-700">
                            {activeDecision.status === "approved"
                              ? "ملاحظة الاعتماد (اختياري)"
                              : activeDecision.status === "cancelled"
                              ? "سبب إلغاء الإجازة"
                              : "سبب رفض الإجازة"}
                            <input
                              type="text"
                              value={activeDecision.notes}
                              onChange={(e) =>
                                setPendingDecision({ ...activeDecision, notes: e.target.value })
                              }
                              className="mt-1 w-full rounded-lg border border-navy-200 bg-white px-2.5 py-1 text-xs outline-none"
                            />
                          </label>
                          <div className="flex items-center justify-end gap-1.5">
                            <button
                              type="button"
                              disabled={submitting}
                              onClick={() => setPendingDecision(null)}
                              className="rounded-lg border border-navy-200 bg-white px-2.5 py-1 text-xs font-semibold text-navy-700"
                            >
                              تراجع
                            </button>
                            <button
                              type="button"
                              disabled={submitting}
                              onClick={() =>
                                void submitLeaveDecision(
                                  activeDecision.id,
                                  activeDecision.status,
                                  activeDecision.notes,
                                )
                              }
                              className={`rounded-lg px-2.5 py-1 text-xs font-semibold text-white disabled:opacity-50 ${
                                activeDecision.status === "approved" ? "bg-emerald-700" : "bg-rose-600"
                              }`}
                            >
                              تأكيد القرار
                            </button>
                          </div>
                        </div>
                      ) : isAdmin && r.status === "pending" ? (
                        <div className="flex items-center justify-center gap-1.5">
                          <button
                            type="button"
                            disabled={submitting}
                            onClick={() => void handleDecideRequest(r.id, "approved")}
                            className="rounded-lg bg-emerald-700 px-2.5 py-1 text-xs font-semibold whitespace-nowrap shrink-0 text-white hover:bg-emerald-800 disabled:opacity-50"
                          >
                            قبول
                          </button>
                          <button
                            type="button"
                            disabled={submitting}
                            onClick={() => void handleDecideRequest(r.id, "rejected")}
                            className="rounded-lg bg-rose-600 px-2.5 py-1 text-xs font-semibold whitespace-nowrap shrink-0 text-white hover:bg-rose-700 disabled:opacity-50"
                          >
                            رفض
                          </button>
                        </div>
                      ) : isAdmin && r.status === "approved" ? (
                        <button
                          type="button"
                          disabled={submitting}
                          onClick={() => void handleDecideRequest(r.id, "cancelled")}
                          className="rounded-lg bg-rose-600 px-2.5 py-1 text-xs font-semibold whitespace-nowrap shrink-0 text-white hover:bg-rose-700 disabled:opacity-50"
                        >
                          إلغاء الإجازة وعكس الرصيد
                        </button>
                      ) : (
                        <span className="text-xs text-navy-400">مكتمل</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* Request Leave Modal */}
      {requestModalOpen && (
        <Modal alignTop onClose={() => setRequestModalOpen(false)}>
          <form onSubmit={handleCreateRequest} className="mx-auto w-full min-w-0 max-w-3xl rounded-2xl border border-navy-100 bg-white p-4 shadow-raised sm:p-5 [overflow-wrap:anywhere] [&_div]:min-w-0 [&_fieldset]:min-w-0 [&_input]:min-w-0 [&_select]:min-w-0 [&_textarea]:min-w-0 space-y-3">
            <h3 className="text-base font-bold text-navy-900">طلب إجازة جديدة</h3>
            {requestFormError && (
              <p role="alert" className="rounded-lg border border-rose-200 bg-rose-50 p-2.5 text-xs font-semibold text-rose-700">
                {requestFormError}
              </p>
            )}
            <div>
              <label className="mb-1 block text-xs font-semibold text-navy-700">الموظف *</label>
              <select
                required
                value={reqStaffId}
                onChange={(e) => setReqStaffId(e.target.value)}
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
            <div>
              <label className="mb-1 block text-xs font-semibold text-navy-700">نوع الإجازة *</label>
              <select
                required
                value={reqTypeId}
                onChange={(e) => setReqTypeId(e.target.value)}
                className="w-full rounded-xl border border-navy-200 p-2.5 text-sm outline-none"
              >
                <option value="">اختر نوع الإجازة...</option>
                {leaveTypes.map((t) => (
                  <option key={t.id} value={t.code}>
                    {t.nameAr} {t.isPaid ? "(مدفوعة)" : "(غير مدفوعة)"}
                  </option>
                ))}
              </select>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="mb-1 block text-xs font-semibold text-navy-700">من تاريخ *</label>
                <input
                  required
                  type="date"
                  value={reqStartDate}
                  onChange={(e) => setReqStartDate(e.target.value)}
                  className="w-full rounded-xl border border-navy-200 p-2.5 text-sm outline-none"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-semibold text-navy-700">إلى تاريخ *</label>
                <input
                  required
                  type="date"
                  value={reqEndDate}
                  onChange={(e) => setReqEndDate(e.target.value)}
                  className="w-full rounded-xl border border-navy-200 p-2.5 text-sm outline-none"
                />
              </div>
            </div>
            {previewDays !== null ? (
              <p className="text-xs font-semibold tabular-nums text-navy-600">
                المدة المحتسبة: {previewDays} {previewDays === 1 ? "يوم واحد" : "أيام"}
              </p>
            ) : (
              <p className="text-xs font-semibold text-rose-700">تاريخ النهاية يجب ألا يسبق تاريخ البداية.</p>
            )}
            <div>
              <label className="mb-1 block text-xs font-semibold text-navy-700">سبب الإجازة *</label>
              <textarea
                required
                rows={3}
                value={reqReason}
                onChange={(e) => setReqReason(e.target.value)}
                placeholder="اكتب سبب طلب الإجازة..."
                className="w-full rounded-xl border border-navy-200 p-2.5 text-sm outline-none"
              />
            </div>
            <label className="block text-xs font-semibold text-navy-700">
              مرجع المستند المقدم للمراجع
              <input
                type="text"
                maxLength={160}
                required={leaveTypes.find((type) => type.code === reqTypeId)?.requiresAttachment === true}
                value={reqAttachmentRef}
                onChange={(e) => setReqAttachmentRef(e.target.value)}
                className="mt-1 w-full rounded-xl border border-navy-200 p-2.5 text-sm"
              />
              <span className="mt-1 block font-normal text-navy-500">
                يسجل مرجع مستند ورقي أو محفوظ لدى المركز؛ لا يرفع ملفًا ولا يثبت فحص محتواه. يراجعه المسؤول قبل الاعتماد.
              </span>
            </label>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setRequestModalOpen(false)}
                className="rounded-xl border border-navy-200 px-3 py-1.5 text-xs font-semibold text-navy-700"
              >
                إلغاء
              </button>
              <button
                type="submit"
                disabled={submitting}
                className="rounded-xl bg-navy-800 px-4 py-1.5 text-xs font-semibold text-white"
              >
                {submitting ? "جاري الحفظ..." : "إرسال طلب الإجازة"}
              </button>
            </div>
          </form>
        </Modal>
      )}

      {/* Adjust Balance Modal */}
      {adjustModalOpen && (
        <Modal alignTop onClose={() => setAdjustModalOpen(false)}>
          <form onSubmit={handleAdjustBalance} className="mx-auto w-full min-w-0 max-w-3xl rounded-2xl border border-navy-100 bg-white p-4 shadow-raised sm:p-5 [overflow-wrap:anywhere] [&_div]:min-w-0 [&_fieldset]:min-w-0 [&_input]:min-w-0 [&_select]:min-w-0 [&_textarea]:min-w-0 space-y-3">
            <h3 className="text-base font-bold text-navy-900">تعديل رصيد إجازة لموظف</h3>
            {adjustFormError && (
              <p role="alert" className="rounded-lg border border-rose-200 bg-rose-50 p-2.5 text-xs font-semibold text-rose-700">
                {adjustFormError}
              </p>
            )}
            <div>
              <label className="mb-1 block text-xs font-semibold text-navy-700">الموظف *</label>
              <select
                required
                value={adjStaffId}
                onChange={(e) => setAdjStaffId(e.target.value)}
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
            <div>
              <label className="mb-1 block text-xs font-semibold text-navy-700">نوع الإجازة *</label>
              <select
                required
                value={adjTypeId}
                onChange={(e) => setAdjTypeId(e.target.value)}
                className="w-full rounded-xl border border-navy-200 p-2.5 text-sm outline-none"
              >
                <option value="">اختر النوع...</option>
                {leaveTypes.map((t) => (
                  <option key={t.id} value={t.code}>
                    {t.nameAr}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="mb-1 block text-xs font-semibold text-navy-700">عدد الأيام المخصصة *</label>
              <input
                required
                type="number"
                value={adjDays}
                min={0}
                max={366}
                step="any"
                onChange={(e) => setAdjDays(e.target.value)}
                className="w-full rounded-xl border border-navy-200 p-2.5 text-sm outline-none"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-semibold text-navy-700">السبب</label>
              <input
                type="text"
                value={adjReason}
                onChange={(e) => setAdjReason(e.target.value)}
                className="w-full rounded-xl border border-navy-200 p-2.5 text-sm outline-none"
              />
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setAdjustModalOpen(false)}
                className="rounded-xl border border-navy-200 px-3 py-1.5 text-xs font-semibold text-navy-700"
              >
                إلغاء
              </button>
              <button
                type="submit"
                disabled={submitting}
                className="rounded-xl bg-navy-800 px-4 py-1.5 text-xs font-semibold text-white"
              >
                {submitting ? "جاري التعديل..." : "حفظ الرصيد"}
              </button>
            </div>
          </form>
        </Modal>
      )}
    </section>
  );
}
