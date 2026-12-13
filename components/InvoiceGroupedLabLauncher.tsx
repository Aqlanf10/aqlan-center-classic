"use client";

import { useEffect, useState } from "react";
import {
  DEFAULT_LAB_DAYS,
  VITA_BLEACH_SHADES,
  VITA_CLASSICAL_SHADES,
  WORK_TYPES,
  defaultDueDate,
  serializeLabTeeth,
  type LabToothMap,
  type LabToothRole,
} from "@/lib/lab";
import { CLINIC_ZONE_FALLBACK } from "@/lib/clinicZone";
import { clinicDateString } from "@/lib/schedule";

interface LabPartyOption {
  id: number;
  name: string;
  kind: string;
  isActive: boolean;
}

export interface InvoiceGroupedLabLauncherProps {
  patientId: number;
  visitId?: number;
  teeth: number[];
  workTypes: string[];
  doctors: { id: number; name: string }[];
  defaultDoctorId: number | null;
}

const SHADE_OPTIONS = [...VITA_CLASSICAL_SHADES, ...VITA_BLEACH_SHADES];

export function buildGroupedInvoiceLabPayload(input: {
  patientId: number;
  visitId?: number;
  teeth: number[];
  role?: LabToothRole;
  workType: string;
  partyId: number | null;
  labName: string;
  doctorId: number;
  shade: string;
  note: string;
  sentDate: string;
  dueDate: string;
}) {
  const uniqueTeeth = [...new Set(input.teeth)].filter((code) => Number.isInteger(code) && code > 0).sort((a, b) => a - b);
  const toothRole: LabToothRole = input.role ?? (/فينير|veneer/i.test(input.workType) ? "veneer" : "crown");
  const map: LabToothMap = {};
  for (const code of uniqueTeeth) {
    map[code] = toothRole;
  }
  return {
    patientId: input.patientId,
    ...(input.visitId ? { visitId: input.visitId } : {}),
    workType: input.workType.trim(),
    partyId: input.partyId,
    labName: input.labName.trim(),
    doctorId: input.doctorId,
    toothNumbers: serializeLabTeeth(map),
    shade: input.shade.trim() || null,
    note: input.note.trim() || null,
    sentDate: input.sentDate,
    dueDate: input.dueDate,
    source: "manual" as const,
  };
}

export function InvoiceGroupedLabLauncher({
  patientId,
  visitId,
  teeth,
  workTypes,
  doctors,
  defaultDoctorId,
}: InvoiceGroupedLabLauncherProps) {
  const sortedTeeth = [...new Set(teeth)].sort((a, b) => a - b);
  const upperTeeth = sortedTeeth.filter((code) => (code >= 11 && code <= 28) || (code >= 51 && code <= 65));
  const lowerTeeth = sortedTeeth.filter((code) => (code >= 31 && code <= 48) || (code >= 71 && code <= 85));
  const todayISO = clinicDateString(new Date(), CLINIC_ZONE_FALLBACK);

  const [open, setOpen] = useState(false);
  const [labs, setLabs] = useState<LabPartyOption[]>([]);
  const [selectedPartyId, setSelectedPartyId] = useState<string>("");
  const [customLabName, setCustomLabName] = useState<string>("");
  const [workType, setWorkType] = useState<string>(() => workTypes[0] || WORK_TYPES[0]);
  const [doctorId, setDoctorId] = useState<string>(() => (defaultDoctorId ? String(defaultDoctorId) : doctors[0] ? String(doctors[0].id) : ""));
  const [shade, setShade] = useState<string>("A2");
  const [dueDate, setDueDate] = useState<string>(() => defaultDueDate(todayISO, DEFAULT_LAB_DAYS));
  const [note, setNote] = useState<string>("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [createdOrder, setCreatedOrder] = useState<{ id: number; labName: string; toothNumbers: string | null; shade: string | null } | null>(null);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    fetch("/api/parties?kind=lab", { cache: "no-store", signal: controller.signal })
      .then(async (res) => {
        if (!res.ok) return;
        const rows: unknown = await res.json();
        if (!controller.signal.aborted && Array.isArray(rows)) {
          const activeLabs = (rows as LabPartyOption[]).filter((item) => item && item.isActive !== false);
          setLabs(activeLabs);
          setSelectedPartyId((current) => current || (activeLabs[0] ? String(activeLabs[0].id) : ""));
        }
      })
      .catch(() => {});
    return () => controller.abort();
  }, [open]);

  useEffect(() => {
    if (!doctorId && defaultDoctorId) setDoctorId(String(defaultDoctorId));
  }, [defaultDoctorId, doctorId]);

  const chosenParty = labs.find((lab) => String(lab.id) === selectedPartyId) ?? null;
  const resolvedLabName = chosenParty ? chosenParty.name : customLabName.trim();

  async function submitGroupedOrder() {
    if (busy) return;
    const numericDoctorId = Number(doctorId);
    if (!Number.isInteger(numericDoctorId) || numericDoctorId <= 0) {
      setError("حدّد الطبيب المعالج قبل إرسال طلب المختبر الموحّد.");
      return;
    }
    if (!resolvedLabName) {
      setError("اختر المختبر أو اكتب اسمه قبل الإرسال.");
      return;
    }
    if (!shade.trim()) {
      setError("حدّد اللون المطلوب قبل إرسال الطلب.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const payload = buildGroupedInvoiceLabPayload({
        patientId,
        visitId,
        teeth: sortedTeeth,
        workType,
        partyId: chosenParty ? chosenParty.id : null,
        labName: resolvedLabName,
        doctorId: numericDoctorId,
        shade,
        note,
        sentDate: todayISO,
        dueDate,
      });
      const response = await fetch("/api/lab", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await response.json().catch(() => null);
      if (!response.ok) {
        setError(data?.message ?? "تعذّر إنشاء طلب المختبر الموحّد.");
        return;
      }
      setCreatedOrder({
        id: data.id,
        labName: data.labName ?? resolvedLabName,
        toothNumbers: data.toothNumbers ?? payload.toothNumbers,
        shade: data.shade ?? payload.shade,
      });
      setOpen(false);
    } catch {
      setError("تعذّر الاتصال بالخادم أثناء إرسال طلب المختبر.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      data-testid="invoice-grouped-lab-launcher"
      className="mb-3 rounded-xl border border-slate-200 bg-slate-50 p-3 text-xs text-slate-800"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <p className="font-bold text-slate-900">
            طلب مختبر موحّد لعدد <span className="tabular-nums">{sortedTeeth.length}</span> أسنان
            {upperTeeth.length > 0 && lowerTeeth.length > 0 ? " (الفك العلوي والسفلي)" : ""}
          </p>
          <p className="mt-0.5 text-slate-600 tabular-nums">
            الأسنان المحددة: {sortedTeeth.join("، ")}
          </p>
        </div>
        <button
          type="button"
          data-testid="invoice-grouped-lab-toggle"
          onClick={() => setOpen((prev) => !prev)}
          className="min-h-10 whitespace-nowrap shrink-0 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-bold text-slate-900 hover:bg-slate-100"
        >
          {open ? "إغلاق نموذج المختبر" : "إنشاء طلب مختبر واحد للأسنان"}
        </button>
      </div>

      {createdOrder ? (
        <p role="status" data-testid="invoice-grouped-lab-created" className="mt-2 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 font-bold text-emerald-900 tabular-nums">
          أُنشئ طلب المختبر الموحّد #{createdOrder.id} لدى {createdOrder.labName} · اللون {createdOrder.shade ?? "—"} · الأسنان: {createdOrder.toothNumbers}
        </p>
      ) : null}

      {open ? (
        <div className="mt-3 grid gap-3 border-t border-slate-200 pt-3 sm:grid-cols-2" data-testid="invoice-grouped-lab-form">
          <label className="block">
            <span className="mb-1 block font-bold text-slate-700">المختبر</span>
            {labs.length > 0 ? (
              <select
                aria-label="المختبر للطلب الموحد"
                value={selectedPartyId}
                onChange={(e) => setSelectedPartyId(e.target.value)}
                className="min-h-10 w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
              >
                <option value="">اسم مختبر يدوي…</option>
                {labs.map((lab) => (
                  <option key={lab.id} value={String(lab.id)}>
                    {lab.name}
                  </option>
                ))}
              </select>
            ) : null}
            {(!labs.length || !selectedPartyId) ? (
              <input
                type="text"
                aria-label="اسم المختبر"
                placeholder="اكتب اسم المختبر"
                value={customLabName}
                onChange={(e) => setCustomLabName(e.target.value)}
                maxLength={80}
                className="mt-1.5 min-h-10 w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
              />
            ) : null}
          </label>

          <label className="block">
            <span className="mb-1 block font-bold text-slate-700">اللون (Shade)</span>
            <select
              aria-label="اللون للطلب الموحد"
              value={shade}
              onChange={(e) => setShade(e.target.value)}
              className="min-h-10 w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs tabular-nums"
            >
              {SHADE_OPTIONS.map((code) => (
                <option key={code} value={code}>
                  {code}
                </option>
              ))}
            </select>
          </label>

          <label className="block">
            <span className="mb-1 block font-bold text-slate-700">نوع العمل المعملي</span>
            <select
              aria-label="نوع العمل المعملي"
              value={workType}
              onChange={(e) => setWorkType(e.target.value)}
              className="min-h-10 w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
            >
              {[...new Set([...workTypes, ...WORK_TYPES])].map((type) => (
                <option key={type} value={type}>
                  {type}
                </option>
              ))}
            </select>
          </label>

          <label className="block">
            <span className="mb-1 block font-bold text-slate-700">الطبيب المعالج</span>
            <select
              aria-label="الطبيب المعالج لطلب المختبر"
              value={doctorId}
              onChange={(e) => setDoctorId(e.target.value)}
              className="min-h-10 w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
            >
              <option value="">اختر الطبيب</option>
              {doctors.map((doc) => (
                <option key={doc.id} value={String(doc.id)}>
                  {doc.name}
                </option>
              ))}
            </select>
          </label>

          <label className="block">
            <span className="mb-1 block font-bold text-slate-700">موعد التسليم المطلوب</span>
            <input
              type="date"
              aria-label="موعد تسليم المختبر"
              value={dueDate}
              min={todayISO}
              onChange={(e) => setDueDate(e.target.value)}
              className="min-h-10 w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs tabular-nums"
            />
          </label>

          <label className="block sm:col-span-2">
            <span className="mb-1 block font-bold text-slate-700">ملاحظة وتعليمات المختبر</span>
            <input
              type="text"
              aria-label="ملاحظة طلب المختبر الموحد"
              placeholder="مثال: شفافية قاطعية طبيعية وإطباق متوازن للفكين"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              maxLength={300}
              className="min-h-10 w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
            />
          </label>

          {error ? (
            <p role="alert" className="sm:col-span-2 font-bold text-red-700">
              {error}
            </p>
          ) : null}

          <div className="sm:col-span-2 flex items-center gap-2">
            <button
              type="button"
              disabled={busy}
              data-testid="invoice-grouped-lab-submit"
              onClick={() => void submitGroupedOrder()}
              className="min-h-10 whitespace-nowrap shrink-0 rounded-lg bg-slate-900 px-4 py-2 text-xs font-bold text-white hover:bg-slate-800 disabled:opacity-50"
            >
              {busy ? "جارٍ إرسال الطلب الموحّد…" : `إرسال طلب مختبر واحد (${sortedTeeth.length} أسنان)`}
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
