"use client";

import { useCallback, useEffect, useState } from "react";
import { X, Printer, ShieldAlert, CheckCircle2, Phone, RefreshCw, ArrowRightLeft } from "lucide-react";
import type {
  LabCustodyStageCode,
  LabHandoffProofKind,
  LabOrderCustodyDetail,
  LabResponsibilityRole,
} from "@/lib/lab-operations-custody-types";

const STAGE_OPTIONS: Array<{ code: LabCustodyStageCode; label: string }> = [
  { code: "clinic_dispatch", label: "1. إرسال العيادة" },
  { code: "lab_receive", label: "2. استلام المعمل" },
  { code: "try_in_dispatch", label: "3. إرسال التجربة من المعمل" },
  { code: "try_in_receive", label: "4. استلام التجربة في العيادة" },
  { code: "adjustment_dispatch", label: "5. إرسال التعديل للمعمل (دورة جديدة)" },
  { code: "adjustment_receive", label: "6. استلام التعديل في المعمل" },
  { code: "final_dispatch", label: "7. إرسال النهائي من المعمل" },
  { code: "final_receive", label: "8. استلام النهائي في العيادة" },
  { code: "doctor_close", label: "9. توقيع الطبيب وإغلاق العمل" },
];

type StaffMember = { id: number; displayName: string; role: string; partyId: number | null };

function newKey(prefix: string) {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

export function LabCustodyOperationsDrawer({
  orderId,
  staffDirectory = [],
  onClose,
  onMutated,
}: {
  orderId: number | null;
  staffDirectory?: StaffMember[];
  onClose: () => void;
  onMutated?: () => void;
}) {
  const [detail, setDetail] = useState<LabOrderCustodyDetail | null>(null);
  const [staff, setStaff] = useState<StaffMember[]>(staffDirectory);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const [stageCode, setStageCode] = useState<LabCustodyStageCode>("clinic_dispatch");
  const [applicability, setApplicability] = useState<"recorded" | "not_applicable">("recorded");
  const [proofKind, setProofKind] = useState<LabHandoffProofKind>("clinic_user_ack");
  const [storageDrawer, setStorageDrawer] = useState("");
  const [storageSlot, setStorageSlot] = useState("");
  const [handedByLabel, setHandedByLabel] = useState("");
  const [receivedByLabel, setReceivedByLabel] = useState("");
  const [paperReceiptRef, setPaperReceiptRef] = useState("");
  const [courierName, setCourierName] = useState("");
  const [notes, setNotes] = useState("");

  const [nurseId, setNurseId] = useState("");
  const [coordId, setCoordId] = useState("");
  const [doctorUserId, setDoctorUserId] = useState("");

  const [handoverRole, setHandoverRole] = useState<LabResponsibilityRole>("custody_nurse");
  const [handoverPrimaryId, setHandoverPrimaryId] = useState("");
  const [handoverSubId, setHandoverSubId] = useState("");
  const [handoverReason, setHandoverReason] = useState("");

  const [contactTarget, setContactTarget] = useState<"patient" | "lab">("patient");
  const [contactChannel, setContactChannel] = useState<"phone_call" | "whatsapp_manual" | "in_person">("phone_call");
  const [contactOutcome, setContactOutcome] = useState("answered_needs_followup");
  const [contactNextAt, setContactNextAt] = useState("");
  const [contactNotes, setContactNotes] = useState("");

  const [resolutionNotes, setResolutionNotes] = useState<Record<number, string>>({});

  const loadDetail = useCallback(async (id: number) => {
    try {
      const res = await fetch(`/api/lab/operations?orderId=${id}`, { cache: "no-store" });
      const data = await res.json();
      if (!res.ok) {
        setError(data.message ?? "تعذّر تحميل سلسلة الحيازة.");
        return;
      }
      const d = data.detail as LabOrderCustodyDetail;
      setDetail(d);
      setNurseId(d.responsibilities.custodyNurse.userId ? String(d.responsibilities.custodyNurse.userId) : "");
      setCoordId(d.responsibilities.coordinator.userId ? String(d.responsibilities.coordinator.userId) : "");
      setDoctorUserId(d.responsibilities.closingDoctor.userId ? String(d.responsibilities.closingDoctor.userId) : "");
      setStorageDrawer(d.storageDrawer ?? "");
      setStorageSlot(d.storageSlot ?? "");
      setError(null);
      if (staffDirectory.length === 0) {
        const dashRes = await fetch("/api/lab/operations", { cache: "no-store" });
        if (dashRes.ok) {
          const dash = await dashRes.json();
          if (Array.isArray(dash.staffDirectory)) setStaff(dash.staffDirectory);
        }
      }
    } catch {
      setError("حدث خطأ أثناء تحميل بيانات الحيازة.");
    }
  }, [staffDirectory.length]);

  useEffect(() => {
    if (!orderId) return;
    let active = true;
    fetch(`/api/lab/operations?orderId=${orderId}`, { cache: "no-store" })
      .then(async (res) => {
        const data = await res.json();
        if (!active) return;
        if (!res.ok) {
          setError(data.message ?? "تعذّر تحميل سلسلة الحيازة.");
          return;
        }
        const d = data.detail as LabOrderCustodyDetail;
        setDetail(d);
        setNurseId(d.responsibilities.custodyNurse.userId ? String(d.responsibilities.custodyNurse.userId) : "");
        setCoordId(d.responsibilities.coordinator.userId ? String(d.responsibilities.coordinator.userId) : "");
        setDoctorUserId(d.responsibilities.closingDoctor.userId ? String(d.responsibilities.closingDoctor.userId) : "");
        setStorageDrawer(d.storageDrawer ?? "");
        setStorageSlot(d.storageSlot ?? "");
        setError(null);
      })
      .catch(() => {
        if (active) setError("حدث خطأ أثناء تحميل بيانات الحيازة.");
      });
    return () => {
      active = false;
    };
  }, [orderId]);

  useEffect(() => {
    if (staffDirectory.length > 0) setStaff(staffDirectory);
  }, [staffDirectory]);

  if (!orderId) return null;

  async function postOp(payload: Record<string, unknown>, okMessage: string) {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const res = await fetch("/api/lab/operations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.message ?? "تعذّر تنفيذ العملية.");
        return;
      }
      setMessage(data.replayed ? `${okMessage} (تأكيد دون تكرار)` : okMessage);
      await loadDetail(orderId!);
      onMutated?.();
    } catch {
      setError("تعذّر الاتصال بالخادم.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-slate-900/50 p-3 sm:items-center sm:p-4" dir="rtl" data-testid="lab-custody-drawer">
      <div className="max-h-[92vh] w-full max-w-4xl min-w-0 space-y-4 overflow-y-auto overflow-x-hidden rounded-2xl border border-slate-200 bg-white p-4 text-xs shadow-2xl sm:p-5">
        <div className="flex flex-wrap items-start justify-between gap-2 border-b border-slate-100 pb-3">
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="rounded-lg bg-navy-900 px-2.5 py-1 font-mono text-xs font-black text-white" dir="ltr">
                RX-{orderId}
              </span>
              <span className="font-black text-sm text-navy-950">
                سلسلة الحيازة والتسليم والمتابعة — {detail?.workType ?? "..."}
              </span>
              {detail && (
                <span className="rounded-full bg-indigo-50 px-2.5 py-0.5 font-bold text-indigo-800">
                  {detail.pieceLocationLabel}{detail.storageDrawer && detail.storageSlot ? ` (${detail.storageDrawer}/${detail.storageSlot})` : ""}
                </span>
              )}
              {detail && (
                <span className="rounded-full bg-slate-100 px-2 py-0.5 font-bold text-slate-700">
                  دورة #{detail.currentCycleNo}
                </span>
              )}
            </div>
            {detail && (
              <p className="text-[11px] text-slate-600">
                المريض: <strong className="text-slate-900">{detail.patientName}</strong> · المعمل: <strong>{detail.labName}</strong> ·
                الإجراء التالي: <strong className="text-amber-800">{detail.nextActionLabel ?? "مكتمل"}</strong>
              </p>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <a href={`/print/lab/${orderId}?mode=label`} target="_blank" rel="noopener" className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 font-bold text-slate-700 hover:bg-slate-100">
              <Printer className="h-3.5 w-3.5" /> ملصق الكيس
            </a>
            <a href={`/print/lab/${orderId}?mode=handover`} target="_blank" rel="noopener" className="inline-flex items-center gap-1 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1.5 font-bold text-amber-800 hover:bg-amber-100">
              <Printer className="h-3.5 w-3.5" /> إيصال الحيازة
            </a>
            <button type="button" onClick={() => void loadDetail(orderId)} disabled={busy} className="rounded-lg border border-slate-200 p-1.5 text-slate-600 hover:bg-slate-50" aria-label="تحديث">
              <RefreshCw className="h-4 w-4" />
            </button>
            <button type="button" onClick={onClose} className="rounded-lg border border-slate-200 p-1.5 text-slate-600 hover:bg-slate-50" aria-label="إغلاق">
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {error && <div className="rounded-xl border border-red-200 bg-red-50 px-3 py-2 font-bold text-red-700">{error}</div>}
        {message && <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 font-bold text-emerald-800">{message}</div>}

        {detail && (
          <>
            {detail.linkedAppointments.filter((a) => a.needsCustodyReview).map((a) => (
              <div key={a.id} role="status" className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 font-bold text-amber-950">
                على منسق المعامل مراجعة موعد التركيب النهائي ({a.scheduledDate}، {a.scheduledTime}): القطعة النهائية ليست في درج العيادة الآن. الموعد لم يُلغَ ولم تُرسل رسالة.
              </div>
            ))}
            {/* Open Exceptions for this order */}
            {detail.exceptions.some((e) => e.status !== "resolved") && (
              <section className="space-y-2 rounded-xl border border-amber-200 bg-amber-50/70 p-3">
                <div className="flex items-center gap-1.5 font-black text-amber-900">
                  <ShieldAlert className="h-4 w-4 shrink-0" />
                  استثناءات مفتوحة على هذا الطلب (تبقى حتى تُحل)
                </div>
                {detail.exceptions.filter((e) => e.status !== "resolved").map((ex) => (
                  <div key={ex.id} className="flex flex-col gap-2 rounded-lg border border-amber-200 bg-white p-2.5 sm:flex-row sm:items-center sm:justify-between">
                    <div className="min-w-0 space-y-0.5">
                      <div className="font-bold text-slate-900">
                        {ex.labelAr} {ex.escalatedToOwner ? <span className="rounded bg-red-100 px-1.5 py-0.5 text-[10px] text-red-800">مصعّد للمالك</span> : null}
                      </div>
                      <div className="text-[11px] text-slate-600">{ex.summary}</div>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <input
                        type="text"
                        placeholder="ملاحظة الحل..."
                        value={resolutionNotes[ex.id] ?? ""}
                        onChange={(e) => setResolutionNotes((prev) => ({ ...prev, [ex.id]: e.target.value }))}
                        className="min-w-0 rounded-lg border border-slate-300 px-2 py-1 text-[11px]"
                      />
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void postOp({ action: "resolve_exception", exceptionId: ex.id, resolutionNote: resolutionNotes[ex.id] ?? "" }, "تم إغلاق الاستثناء.")}
                        className="rounded-lg bg-emerald-700 px-2.5 py-1 font-bold text-white hover:bg-emerald-800 disabled:opacity-50"
                      >
                        حل وإغلاق
                      </button>
                    </div>
                  </div>
                ))}
              </section>
            )}

            {/* Responsibility assignment + Substitute handover */}
            <section className="grid gap-3 rounded-xl border border-slate-200 bg-slate-50/70 p-3 sm:grid-cols-2">
              <div className="space-y-2">
                <h4 className="font-black text-navy-950">تعيين المسؤولين من حسابات النظام</h4>
                <div className="grid gap-2 sm:grid-cols-3">
                  <label className="grid gap-1 font-bold text-slate-700">
                    ممرضة الحيازة والأدراج
                    <select value={nurseId} onChange={(e) => setNurseId(e.target.value)} className="rounded-lg border border-slate-300 bg-white px-2 py-1.5 font-normal">
                      <option value="">غير معيّن</option>
                      {staff.map((u) => <option key={u.id} value={String(u.id)}>{u.displayName}</option>)}
                    </select>
                    {detail.responsibilities.custodyNurse.substituteReason && (
                      <span className="text-[10px] text-amber-700">البديل الفعّال: {detail.responsibilities.custodyNurse.effectiveName}</span>
                    )}
                  </label>
                  <label className="grid gap-1 font-bold text-slate-700">
                    المنسّق للمتابعة والمواعيد
                    <select value={coordId} onChange={(e) => setCoordId(e.target.value)} className="rounded-lg border border-slate-300 bg-white px-2 py-1.5 font-normal">
                      <option value="">غير معيّن</option>
                      {staff.map((u) => <option key={u.id} value={String(u.id)}>{u.displayName}</option>)}
                    </select>
                    {detail.responsibilities.coordinator.substituteReason && (
                      <span className="text-[10px] text-amber-700">البديل الفعّال: {detail.responsibilities.coordinator.effectiveName}</span>
                    )}
                  </label>
                  <label className="grid gap-1 font-bold text-slate-700">
                    الطبيب المغلق للتركيب
                    <select value={doctorUserId} onChange={(e) => setDoctorUserId(e.target.value)} className="rounded-lg border border-slate-300 bg-white px-2 py-1.5 font-normal">
                      <option value="">غير معيّن</option>
                      {staff.map((u) => <option key={u.id} value={String(u.id)}>{u.displayName}</option>)}
                    </select>
                  </label>
                </div>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void postOp({
                    action: "assign_owners",
                    orderId,
                    custodyNurseUserId: nurseId ? Number(nurseId) : null,
                    coordinatorUserId: coordId ? Number(coordId) : null,
                    closingDoctorUserId: doctorUserId ? Number(doctorUserId) : null,
                  }, "تم حفظ مسؤولي الطلب.")}
                  className="rounded-lg bg-navy-900 px-3 py-1.5 font-bold text-white hover:bg-navy-800 disabled:opacity-50"
                >
                  حفظ المسؤولين
                </button>
              </div>

              <div className="space-y-2">
                <h4 className="flex items-center gap-1 font-black text-navy-950">
                  <ArrowRightLeft className="h-3.5 w-3.5" /> تعيين بديل عند الغياب وتوثيق الانتقال
                </h4>
                <div className="grid gap-2 sm:grid-cols-3">
                  <select value={handoverRole} onChange={(e) => setHandoverRole(e.target.value as LabResponsibilityRole)} className="rounded-lg border border-slate-300 bg-white px-2 py-1.5">
                    <option value="custody_nurse">ممرضة الحيازة</option>
                    <option value="coordinator">المنسّق</option>
                    <option value="closing_doctor">الطبيب المغلق</option>
                  </select>
                  <select value={handoverPrimaryId} onChange={(e) => setHandoverPrimaryId(e.target.value)} className="rounded-lg border border-slate-300 bg-white px-2 py-1.5">
                    <option value="">المسؤول الغائب...</option>
                    {staff.map((u) => <option key={u.id} value={String(u.id)}>{u.displayName}</option>)}
                  </select>
                  <select value={handoverSubId} onChange={(e) => setHandoverSubId(e.target.value)} className="rounded-lg border border-slate-300 bg-white px-2 py-1.5">
                    <option value="">البديل المكلّف...</option>
                    {staff.map((u) => <option key={u.id} value={String(u.id)}>{u.displayName}</option>)}
                  </select>
                </div>
                <div className="flex flex-wrap gap-2">
                  <input type="text" placeholder="سبب التحويل (إجازة/غياب)..." value={handoverReason} onChange={(e) => setHandoverReason(e.target.value)} className="min-w-0 flex-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5" />
                  <button
                    type="button"
                    disabled={busy || !handoverPrimaryId || !handoverSubId || handoverReason.trim().length < 3}
                    onClick={() => void postOp({
                      action: "record_handover",
                      roleKind: handoverRole,
                      orderId,
                      primaryUserId: Number(handoverPrimaryId),
                      substituteUserId: Number(handoverSubId),
                      reason: handoverReason,
                    }, "تم توثيق انتقال المسؤولية للبديل.")}
                    className="rounded-lg border border-indigo-300 bg-indigo-50 px-3 py-1.5 font-bold text-indigo-800 hover:bg-indigo-100 disabled:opacity-50"
                  >
                    تحويل للبديل
                  </button>
                </div>
              </div>
            </section>

            {/* 8 Handoffs + 9th Doctor Sign-Off Form */}
            <section className="space-y-3 rounded-xl border border-slate-200 p-3">
              <h4 className="font-black text-navy-950">توثيق تسليم واستلام جديد (8 إثباتات + التوقيع التاسع للطبيب)</h4>
              <div className="grid gap-2 sm:grid-cols-3">
                <label className="grid gap-1 font-bold text-slate-700">
                  المرحلة
                  <select value={stageCode} onChange={(e) => setStageCode(e.target.value as LabCustodyStageCode)} className="rounded-lg border border-slate-300 bg-white px-2 py-1.5 font-normal">
                    {STAGE_OPTIONS.map((s) => <option key={s.code} value={s.code}>{s.label}</option>)}
                  </select>
                </label>
                <label className="grid gap-1 font-bold text-slate-700">
                  طريقة الإثبات
                  <select value={applicability === "not_applicable" ? "not_applicable" : proofKind} onChange={(e) => {
                    if (e.target.value === "not_applicable") {
                      setApplicability("not_applicable");
                      setProofKind("not_applicable_mark");
                    } else {
                      setApplicability("recorded");
                      setProofKind(e.target.value as LabHandoffProofKind);
                    }
                  }} className="rounded-lg border border-slate-300 bg-white px-2 py-1.5 font-normal">
                    <option value="clinic_user_ack">إقرار مستخدم العيادة</option>
                    <option value="courier_paper_signed">إيصال ورقي / إقرار المندوب عبر موظف العيادة</option>
                    <option value="lab_portal_ack">تأكيد المعمل المباشر</option>
                    <option value="doctor_clinical_signoff">توقيع الطبيب السريري (الإغلاق التاسع)</option>
                    <option value="not_applicable">لا ينطبق (طلب بدون تجربة)</option>
                  </select>
                </label>
                <div className="grid grid-cols-2 gap-1.5">
                  <label className="grid gap-1 font-bold text-slate-700">
                    الدرج
                    <input type="text" placeholder="مثال: D-02" value={storageDrawer} onChange={(e) => setStorageDrawer(e.target.value)} className="min-w-0 rounded-lg border border-slate-300 px-2 py-1.5 font-normal" />
                  </label>
                  <label className="grid gap-1 font-bold text-slate-700">
                    الخانة
                    <input type="text" placeholder="مثال: S-05" value={storageSlot} onChange={(e) => setStorageSlot(e.target.value)} className="min-w-0 rounded-lg border border-slate-300 px-2 py-1.5 font-normal" />
                  </label>
                </div>
              </div>
              <div className="grid gap-2 sm:grid-cols-4">
                <input type="text" placeholder="المسلّم..." value={handedByLabel} onChange={(e) => setHandedByLabel(e.target.value)} className="rounded-lg border border-slate-300 px-2.5 py-1.5" />
                <input type="text" placeholder="المستلم..." value={receivedByLabel} onChange={(e) => setReceivedByLabel(e.target.value)} className="rounded-lg border border-slate-300 px-2.5 py-1.5" />
                <input type="text" placeholder="رقم الإيصال الورقي..." value={paperReceiptRef} onChange={(e) => setPaperReceiptRef(e.target.value)} className="rounded-lg border border-slate-300 px-2.5 py-1.5" />
                <input type="text" placeholder="اسم المندوب..." value={courierName} onChange={(e) => setCourierName(e.target.value)} className="rounded-lg border border-slate-300 px-2.5 py-1.5" />
              </div>
              <div className="flex flex-wrap gap-2">
                <input type="text" placeholder="ملاحظات التسليم أو الإغلاق الطبي..." value={notes} onChange={(e) => setNotes(e.target.value)} className="min-w-0 flex-1 rounded-lg border border-slate-300 px-2.5 py-1.5" />
                <button
                  type="button"
                  disabled={busy}
                  data-testid="lab-record-handoff-submit"
                  onClick={() => void postOp({
                    action: "record_handoff",
                    orderId,
                    stageCode,
                    applicability,
                    proofKind,
                    storageDrawer: storageDrawer || null,
                    storageSlot: storageSlot || null,
                    handedByLabel: handedByLabel || null,
                    receivedByLabel: receivedByLabel || null,
                    paperReceiptRef: paperReceiptRef || null,
                    courierName: courierName || null,
                    notes: notes || null,
                    idempotencyKey: newKey(`handoff_${orderId}_${stageCode}`),
                  }, "تم توثيق حركة الحيازة.")}
                  className="inline-flex items-center gap-1 rounded-lg bg-emerald-700 px-3.5 py-2 font-bold text-white hover:bg-emerald-800 disabled:opacity-50"
                >
                  <CheckCircle2 className="h-3.5 w-3.5" /> تسجيل الإثبات
                </button>
              </div>

              {/* Handoff History Table */}
              <div className="overflow-x-auto rounded-lg border border-slate-200">
                <table className="w-full text-right text-[11px]">
                  <thead className="bg-slate-50 text-slate-600">
                    <tr>
                      <th className="px-2 py-1.5">الدورة</th>
                      <th className="px-2 py-1.5">المرحلة</th>
                      <th className="px-2 py-1.5">المكان بعد الحركة</th>
                      <th className="px-2 py-1.5">المسلّم ← المستلم</th>
                      <th className="px-2 py-1.5">وثّقه / المرجع</th>
                      <th className="px-2 py-1.5">الملاحظات الداخلية</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {detail.handoffs.length === 0 ? (
                      <tr><td colSpan={6} className="px-3 py-3 text-center text-slate-400">لا توجد حركات مسجلة بعد.</td></tr>
                    ) : detail.handoffs.map((h) => (
                      <tr key={h.id}>
                        <td className="px-2 py-1.5 font-mono">#{h.cycleNo}</td>
                        <td className="px-2 py-1.5 font-bold text-slate-800">{h.stageLabelAr}</td>
                        <td className="px-2 py-1.5">
                          {h.applicability === "not_applicable" ? <span className="text-slate-500">لا ينطبق</span> : `${h.locationAfter}${h.storageDrawer ? ` (${h.storageDrawer}/${h.storageSlot})` : ""}`}
                        </td>
                        <td className="px-2 py-1.5">{(h.handedByLabel || "—")} ← {(h.receivedByLabel || "—")}</td>
                        <td className="px-2 py-1.5 text-slate-600">
                          {h.recordedByName}{h.paperReceiptRef ? ` · إيصال: ${h.paperReceiptRef}` : ""}{h.courierName ? ` · مندوب: ${h.courierName}` : ""}
                        </td>
                        <td className="max-w-64 whitespace-pre-wrap break-words px-2 py-1.5 text-slate-700">{h.notes || "—"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>

            {/* Contact Attempts & Absence Reschedule */}
            <section className="space-y-2 rounded-xl border border-slate-200 bg-slate-50/50 p-3">
              <h4 className="flex items-center gap-1.5 font-black text-navy-950">
                <Phone className="h-3.5 w-3.5" /> محاولات التواصل وإعادة الجدولة عند غياب المريض أو الطبيب
              </h4>
              <div className="grid gap-2 sm:grid-cols-4">
                <select value={contactTarget} onChange={(e) => setContactTarget(e.target.value as "patient" | "lab")} className="rounded-lg border border-slate-300 bg-white px-2 py-1.5">
                  <option value="patient">مع المريض</option>
                  <option value="lab">مع المعمل</option>
                </select>
                <select value={contactChannel} onChange={(e) => setContactChannel(e.target.value as "phone_call" | "whatsapp_manual" | "in_person")} className="rounded-lg border border-slate-300 bg-white px-2 py-1.5">
                  <option value="phone_call">اتصال هاتفي مباشر</option>
                  <option value="whatsapp_manual">واتساب (فتح يدوي للموظف)</option>
                  <option value="in_person">حضوري في العيادة</option>
                </select>
                <select value={contactOutcome} onChange={(e) => setContactOutcome(e.target.value)} className="rounded-lg border border-slate-300 bg-white px-2 py-1.5">
                  <option value="answered_needs_followup">رد — يحتاج متابعة</option>
                  <option value="answered_booked">رد — تم حجز الموعد</option>
                  <option value="no_answer">لم يرد</option>
                  <option value="patient_absent_reschedule">غياب المريض ← إعادة جدولة</option>
                  <option value="doctor_absent_reschedule">غياب الطبيب ← إعادة جدولة</option>
                  <option value="lab_confirmed_eta">المعمل أكد موعد التسليم</option>
                  <option value="lab_delayed">المعمل أبلغ بتأخير</option>
                </select>
                <input type="datetime-local" value={contactNextAt} onChange={(e) => setContactNextAt(e.target.value)} className="rounded-lg border border-slate-300 bg-white px-2 py-1.5" />
              </div>
              <div className="flex flex-wrap gap-2">
                <input type="text" placeholder="ملاحظة التواصل أو سبب إعادة الجدولة..." value={contactNotes} onChange={(e) => setContactNotes(e.target.value)} className="min-w-0 flex-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5" />
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void postOp({
                    action: "record_contact_attempt",
                    orderId,
                    appointmentId: detail.linkedAppointments[0]?.id ?? null,
                    targetKind: contactTarget,
                    channel: contactChannel,
                    outcome: contactOutcome,
                    nextAttemptAt: contactNextAt ? new Date(contactNextAt).toISOString() : null,
                    notes: contactNotes || null,
                    idempotencyKey: newKey(`contact_${orderId}`),
                  }, "تم توثيق محاولة التواصل.")}
                  className="rounded-lg bg-navy-900 px-3 py-1.5 font-bold text-white hover:bg-navy-800 disabled:opacity-50"
                >
                  حفظ المحاولة
                </button>
              </div>
              {detail.contactAttempts.length > 0 && (
                <ul className="space-y-1 text-[11px] text-slate-600">
                  {detail.contactAttempts.slice(0, 4).map((c) => (
                    <li key={c.id} className="flex flex-wrap justify-between gap-2 rounded bg-white px-2 py-1">
                      <span>[{c.targetKind}/{c.channel}] <strong>{c.outcome}</strong> {c.notes ? `— ${c.notes}` : ""}</span>
                      <span dir="ltr">{c.recordedByName} · {c.createdAt.slice(0, 16).replace("T", " ")}</span>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </>
        )}
      </div>
    </div>
  );
}
