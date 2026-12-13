"use client";

import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, Calendar, ClipboardCheck, Clock, PackageCheck, RefreshCw, ShieldAlert } from "lucide-react";
import type { LabOperationsDashboardSnapshot, LabOperationsQueueRow } from "@/lib/lab-operations-custody-types";

export function LabOperationsQueuesPanel({
  onOpenCustodyDrawer,
  onBookAppointmentOrderId,
  refreshSignal = 0,
}: {
  onOpenCustodyDrawer: (orderId: number, staffDirectory: LabOperationsDashboardSnapshot["staffDirectory"]) => void;
  onBookAppointmentOrderId?: (orderId: number) => void;
  refreshSignal?: number;
}) {
  const [data, setData] = useState<LabOperationsDashboardSnapshot | null>(null);
  const [activeTab, setActiveTab] = useState<"overdue" | "arrived_unbooked" | "urgent_today">("arrived_unbooked");
  const [showAuditModal, setShowAuditModal] = useState(false);
  const [auditStatuses, setAuditStatuses] = useState<Record<number, { status: "present_matched" | "present_wrong_drawer" | "missing"; drawer: string; slot: string }>>({});
  const [resolveNoteById, setResolveNoteById] = useState<Record<number, string>>({});
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadDashboard = useCallback(async () => {
    try {
      const res = await fetch("/api/lab/operations", { cache: "no-store" });
      if (!res.ok) return;
      const json = (await res.json()) as LabOperationsDashboardSnapshot;
      setData(json);
      const defaults: Record<number, { status: "present_matched" | "present_wrong_drawer" | "missing"; drawer: string; slot: string }> = {};
      for (const piece of json.drawerPieces) {
        defaults[piece.orderId] = {
          status: "present_matched",
          drawer: piece.storageDrawer ?? "",
          slot: piece.storageSlot ?? "",
        };
      }
      setAuditStatuses(defaults);
    } catch {
      // silent refresh fallback
    }
  }, []);

  useEffect(() => {
    let active = true;
    fetch("/api/lab/operations", { cache: "no-store" })
      .then(async (res) => {
        if (!res.ok || !active) return;
        const json = (await res.json()) as LabOperationsDashboardSnapshot;
        if (!active) return;
        setData(json);
        const defaults: Record<number, { status: "present_matched" | "present_wrong_drawer" | "missing"; drawer: string; slot: string }> = {};
        for (const piece of json.drawerPieces) {
          defaults[piece.orderId] = {
            status: "present_matched",
            drawer: piece.storageDrawer ?? "",
            slot: piece.storageSlot ?? "",
          };
        }
        setAuditStatuses(defaults);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [refreshSignal]);

  async function syncAndRefresh() {
    setBusy(true);
    setError(null);
    try {
      await fetch("/api/lab/operations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "sync_exceptions" }),
      });
      await loadDashboard();
    } finally {
      setBusy(false);
    }
  }

  async function handleResolveException(exceptionId: number) {
    setBusy(true);
    setError(null);
    setFeedback(null);
    try {
      const res = await fetch("/api/lab/operations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "resolve_exception",
          exceptionId,
          resolutionNote: resolveNoteById[exceptionId] ?? "",
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        setError(json.message ?? "تعذّر إغلاق الاستثناء.");
        return;
      }
      setFeedback("تم إغلاق الاستثناء وتوثيقه.");
      await loadDashboard();
    } finally {
      setBusy(false);
    }
  }

  async function handleSubmitAudit() {
    if (!data) return;
    setBusy(true);
    setError(null);
    setFeedback(null);
    try {
      const items = data.drawerPieces.map((piece) => {
        const entry = auditStatuses[piece.orderId];
        return {
          orderId: piece.orderId,
          observedStatus: entry?.status ?? "missing",
          observedDrawer: entry?.drawer || null,
          observedSlot: entry?.slot || null,
        };
      });
      const res = await fetch("/api/lab/operations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "submit_daily_piece_audit",
          items,
          idempotencyKey: `audit_${data.today}_${Date.now()}`,
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        setError(json.message ?? "تعذّر حفظ المطابقة اليومية.");
        return;
      }
      setShowAuditModal(false);
      setFeedback(`اكتملت مطابقة الأدراج: طابق ${json.matchedCount} من ${json.expectedCount} (${json.discrepancyCount} فروقات مصعّدة).`);
      await loadDashboard();
    } finally {
      setBusy(false);
    }
  }

  if (!data) return null;

  const activeQueue: LabOperationsQueueRow[] =
    activeTab === "overdue"
      ? data.queues.overdueAtLab
      : activeTab === "arrived_unbooked"
        ? data.queues.arrivedWithoutAppointment
        : data.queues.urgentToday;

  return (
    <section className="space-y-4 rounded-2xl border border-slate-200 bg-white p-4 text-xs shadow-2xs" dir="rtl" data-testid="lab-operations-queues-panel">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="space-y-0.5">
          <h2 className="text-sm font-black text-navy-950">لوحة متابعة القطع، المواعيد والاستثناءات اليومية</h2>
          <p className="text-[11px] text-slate-600">
            كل قطعة لها معرّف <span className="font-mono font-bold">RX-#</span> ومكان حالي ومسؤول محدد — الاستثناءات لا تختفي قبل المعالجة.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={() => setShowAuditModal(true)}
            data-testid="lab-daily-audit-open"
            className="inline-flex items-center gap-1.5 rounded-xl border border-indigo-200 bg-indigo-50 px-3 py-1.5 font-bold text-indigo-800 hover:bg-indigo-100"
          >
            <ClipboardCheck className="h-3.5 w-3.5" /> مطابقة الأدراج نهاية الدوام ({data.drawerPieces.length})
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void syncAndRefresh()}
            className="inline-flex items-center gap-1 rounded-xl border border-slate-200 bg-slate-50 px-3 py-1.5 font-bold text-slate-700 hover:bg-slate-100"
          >
            <RefreshCw className="h-3.5 w-3.5" /> فحص وتحديث
          </button>
        </div>
      </div>

      {error && <div className="rounded-xl border border-red-200 bg-red-50 px-3 py-2 font-bold text-red-700">{error}</div>}
      {feedback && <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 font-bold text-emerald-800">{feedback}</div>}

      {/* End-of-day shift summary cards */}
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
        <div className="rounded-xl border border-slate-200 bg-slate-50 p-2.5">
          <div className="text-[11px] text-slate-500">أعمال مفتوحة</div>
          <div className="text-base font-black text-navy-950">{data.shiftSummary.openOrdersTotal}</div>
        </div>
        <div className="rounded-xl border border-slate-200 bg-slate-50 p-2.5">
          <div className="text-[11px] text-slate-500">في المعمل / النقل</div>
          <div className="text-base font-black text-indigo-800">{data.shiftSummary.atLabCount} / {data.shiftSummary.inTransitCount}</div>
        </div>
        <div className="rounded-xl border border-emerald-200 bg-emerald-50/70 p-2.5">
          <div className="text-[11px] text-emerald-700">في أدراج العيادة</div>
          <div className="text-base font-black text-emerald-900">{data.shiftSummary.inDrawerCount}</div>
        </div>
        <div className="rounded-xl border border-amber-200 bg-amber-50/70 p-2.5">
          <div className="text-[11px] text-amber-800">وصلت بلا موعد</div>
          <div className="text-base font-black text-amber-950">{data.shiftSummary.unbookedArrivedCount}</div>
        </div>
        <div className="rounded-xl border border-red-200 bg-red-50/70 p-2.5">
          <div className="text-[11px] text-red-700">استثناءات مفتوحة (للمالك: {data.shiftSummary.ownerEscalatedCount})</div>
          <div className="text-base font-black text-red-900">{data.shiftSummary.openExceptionCount}</div>
        </div>
      </div>

      {/* 3 Actionable Queues */}
      <div className="space-y-2">
        <div className="flex flex-wrap gap-1.5">
          <button
            type="button"
            onClick={() => setActiveTab("arrived_unbooked")}
            className={`inline-flex items-center gap-1 rounded-xl px-3 py-1.5 font-bold ${activeTab === "arrived_unbooked" ? "bg-navy-900 text-white" : "bg-slate-100 text-slate-700"}`}
          >
            <PackageCheck className="h-3.5 w-3.5" /> وصل ولم يُحجز له موعد ({data.queues.arrivedWithoutAppointment.length})
          </button>
          <button
            type="button"
            onClick={() => setActiveTab("overdue")}
            className={`inline-flex items-center gap-1 rounded-xl px-3 py-1.5 font-bold ${activeTab === "overdue" ? "bg-red-700 text-white" : "bg-slate-100 text-slate-700"}`}
          >
            <Clock className="h-3.5 w-3.5" /> متأخر عند المعمل ({data.queues.overdueAtLab.length})
          </button>
          <button
            type="button"
            onClick={() => setActiveTab("urgent_today")}
            className={`inline-flex items-center gap-1 rounded-xl px-3 py-1.5 font-bold ${activeTab === "urgent_today" ? "bg-amber-600 text-white" : "bg-slate-100 text-slate-700"}`}
          >
            <AlertTriangle className="h-3.5 w-3.5" /> مستعجل اليوم ({data.queues.urgentToday.length})
          </button>
        </div>

        <div className="divide-y divide-slate-100 rounded-xl border border-slate-200">
          {activeQueue.length === 0 ? (
            <div className="p-4 text-center text-slate-400">لا توجد طلبات في هذه القائمة حاليًا.</div>
          ) : activeQueue.slice(0, 20).map((item) => (
            <div key={item.orderId} className="flex flex-col gap-2 p-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0 space-y-0.5">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="rounded bg-slate-900 px-1.5 py-0.5 font-mono text-[11px] font-bold text-white" dir="ltr">{item.reference}</span>
                  <span className="font-bold text-slate-900">{item.patientName}</span>
                  <span className="text-slate-600">— {item.workType}</span>
                  <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-bold text-slate-700">
                    {item.pieceLocationLabel}{item.storageDrawer ? ` (${item.storageDrawer}/${item.storageSlot})` : ""}
                  </span>
                </div>
                <div className="text-[11px] text-slate-500">
                  المعمل: {item.labName} · الاستحقاق: <span dir="ltr">{item.dueDate}</span> · التالي: <strong className="text-slate-800">{item.nextActionLabel ?? "متابعة"}</strong>
                  {item.nextActionOwnerName ? ` (${item.nextActionOwnerName})` : ""}
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {onBookAppointmentOrderId && (item.canBookTryIn || item.canBookFinal) && (
                  <button
                    type="button"
                    onClick={() => onBookAppointmentOrderId(item.orderId)}
                    className="inline-flex items-center gap-1 rounded-lg border border-emerald-200 bg-emerald-50 px-2.5 py-1 font-bold text-emerald-800 hover:bg-emerald-100"
                  >
                    <Calendar className="h-3.5 w-3.5" /> حجز موعد
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => onOpenCustodyDrawer(item.orderId, data.staffDirectory)}
                  className="rounded-lg bg-navy-900 px-2.5 py-1 font-bold text-white hover:bg-navy-800"
                >
                  سلسلة الحيازة
                </button>
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* Persistent Unresolved Exceptions */}
      {data.exceptions.length > 0 && (
        <div className="space-y-2 rounded-xl border border-red-200 bg-red-50/40 p-3">
          <div className="flex items-center gap-1.5 font-black text-red-900">
            <ShieldAlert className="h-4 w-4" /> لوحة الاستثناءات المفتوحة ({data.exceptions.length}) — تبقى ظاهرة حتى تُعالج
          </div>
          <div className="space-y-1.5">
            {data.exceptions.slice(0, 12).map((ex) => (
              <div key={ex.id} className="flex flex-col gap-2 rounded-lg border border-red-200 bg-white p-2.5 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] font-bold text-white" dir="ltr">{ex.reference}</span>
                    <span className="font-bold text-slate-900">{ex.labelAr}</span>
                    {ex.escalatedToOwner && <span className="rounded bg-red-100 px-1.5 py-0.5 text-[10px] font-bold text-red-800">يظهر للمالك</span>}
                  </div>
                  <div className="text-[11px] text-slate-600">{ex.patientName} — {ex.summary}</div>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => onOpenCustodyDrawer(ex.labOrderId, data.staffDirectory)}
                    className="rounded-lg border border-slate-200 px-2 py-1 font-bold text-slate-700 hover:bg-slate-50"
                  >
                    فتح الطلب
                  </button>
                  <input
                    type="text"
                    placeholder="ملاحظة الحل..."
                    value={resolveNoteById[ex.id] ?? ""}
                    onChange={(e) => setResolveNoteById((p) => ({ ...p, [ex.id]: e.target.value }))}
                    className="min-w-0 rounded-lg border border-slate-300 px-2 py-1 text-[11px]"
                  />
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleResolveException(ex.id)}
                    className="rounded-lg bg-emerald-700 px-2.5 py-1 font-bold text-white hover:bg-emerald-800 disabled:opacity-50"
                  >
                    حل
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Daily Piece Audit Modal */}
      {showAuditModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-3" dir="rtl" data-testid="lab-daily-audit-modal">
          <div className="max-h-[85vh] w-full max-w-2xl space-y-3 overflow-y-auto rounded-2xl bg-white p-4 shadow-2xl">
            <div className="flex items-center justify-between border-b border-slate-100 pb-2">
              <h3 className="font-black text-navy-950">المطابقة اليومية للقطع الموجودة في أدراج العيادة</h3>
              <button type="button" onClick={() => setShowAuditModal(false)} className="rounded-lg border border-slate-200 px-2 py-1 text-slate-600">إغلاق</button>
            </div>
            {data.drawerPieces.length === 0 ? (
              <p className="py-4 text-center text-slate-500">لا توجد قطع مسجلة حاليًا داخل أدراج العيادة.</p>
            ) : (
              <div className="space-y-2">
                {data.drawerPieces.map((p) => {
                  const st = auditStatuses[p.orderId] ?? { status: "present_matched", drawer: p.storageDrawer ?? "", slot: p.storageSlot ?? "" };
                  return (
                    <div key={p.orderId} className="grid gap-2 rounded-xl border border-slate-200 p-2.5 sm:grid-cols-3">
                      <div>
                        <div className="font-mono font-bold text-slate-900" dir="ltr">{p.reference}</div>
                        <div className="font-bold text-slate-800">{p.patientName}</div>
                        <div className="text-[11px] text-slate-500">المسجل: {p.storageDrawer}/{p.storageSlot} — {p.stageLabel}</div>
                      </div>
                      <select
                        value={st.status}
                        onChange={(e) => setAuditStatuses((prev) => ({ ...prev, [p.orderId]: { ...st, status: e.target.value as "present_matched" | "present_wrong_drawer" | "missing" } }))}
                        className="rounded-lg border border-slate-300 bg-white px-2 py-1.5"
                      >
                        <option value="present_matched">موجودة ومطابقة للدرج</option>
                        <option value="present_wrong_drawer">موجودة في درج/خانة مختلفة</option>
                        <option value="missing">مفقودة (تصعيد للمالك)</option>
                      </select>
                      <div className="grid grid-cols-2 gap-1.5">
                        <input type="text" placeholder="الدرج الفعلي" value={st.drawer} onChange={(e) => setAuditStatuses((prev) => ({ ...prev, [p.orderId]: { ...st, drawer: e.target.value } }))} className="min-w-0 rounded-lg border border-slate-300 px-2 py-1" />
                        <input type="text" placeholder="الخانة الفعلية" value={st.slot} onChange={(e) => setAuditStatuses((prev) => ({ ...prev, [p.orderId]: { ...st, slot: e.target.value } }))} className="min-w-0 rounded-lg border border-slate-300 px-2 py-1" />
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={() => setShowAuditModal(false)} className="rounded-xl border border-slate-200 px-3 py-1.5 font-bold text-slate-700">إلغاء</button>
              <button type="button" disabled={busy} onClick={() => void handleSubmitAudit()} data-testid="lab-daily-audit-submit" className="rounded-xl bg-navy-900 px-4 py-1.5 font-bold text-white hover:bg-navy-800 disabled:opacity-50">
                اعتماد المطابقة اليومية
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
