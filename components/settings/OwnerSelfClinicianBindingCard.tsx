"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { CheckCircle2, RefreshCw, Stethoscope, UserCheck } from "lucide-react";
import { useSessionActions } from "@/components/SessionProvider";
import { CLINIC_ZONE_FALLBACK } from "@/lib/clinicZone";
import { PRESET_SPECIALTIES } from "@/lib/doctor-permissions";
import { HR_DEPARTMENT_LABEL, type HrDepartment } from "@/lib/hr-shared";
import type {
  OwnerSelfClinicianBindingResult,
  OwnerSelfClinicianBindingStatus,
} from "@/lib/owner-self-clinician-binding";
import { clinicDateString } from "@/lib/schedule";

function makeIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `ownself-${crypto.randomUUID()}`;
  }
  return `ownself-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

export function OwnerSelfClinicianBindingCard() {
  const { setSession } = useSessionActions();
  const [status, setStatus] = useState<OwnerSelfClinicianBindingStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [partyMode, setPartyMode] = useState<"link_existing" | "create_new">("create_new");
  const [selectedPartyId, setSelectedPartyId] = useState("");
  const [newPartyName, setNewPartyName] = useState("");
  const [specialty, setSpecialty] = useState<string>(PRESET_SPECIALTIES[0] ?? "تقويم الأسنان");
  const [partyPhone, setPartyPhone] = useState("");

  const [staffMode, setStaffMode] = useState<"create_or_update" | "link_existing">("create_or_update");
  const [selectedStaffId, setSelectedStaffId] = useState("");
  const [fullName, setFullName] = useState("");
  const [jobTitle, setJobTitle] = useState("استشاري تقويم الأسنان");
  const [department, setDepartment] = useState<HrDepartment>("doctors");
  const [hireDate, setHireDate] = useState(() => clinicDateString(new Date(), CLINIC_ZONE_FALLBACK));

  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<OwnerSelfClinicianBindingResult | null>(null);

  const idempotencyKeyRef = useRef<string>(makeIdempotencyKey());

  const loadStatus = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const res = await fetch("/api/owner/self-clinician-binding", { cache: "no-store" });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        throw new Error(data?.message ?? "تعذّر تحميل حالة ربط المالك بملف الطبيب والموارد البشرية.");
      }
      const s = data as OwnerSelfClinicianBindingStatus;
      setStatus(s);

      if (s.currentBinding.clinicianPartyId !== null) {
        setPartyMode("link_existing");
        setSelectedPartyId(String(s.currentBinding.clinicianPartyId));
      } else {
        const selectable = s.availableDoctorParties.filter((p) => p.selectableForOwner);
        if (selectable.length > 0) {
          setPartyMode("link_existing");
          setSelectedPartyId(String(selectable[0]!.id));
        } else {
          setPartyMode("create_new");
          setNewPartyName(s.ownerDisplayName || "");
        }
      }

      if (s.currentBinding.specialty) {
        setSpecialty(s.currentBinding.specialty);
      }

      if (s.currentBinding.hrStaffId !== null) {
        setStaffMode("create_or_update");
        setFullName(s.currentBinding.hrFullName || s.ownerDisplayName || "");
        setJobTitle(s.currentBinding.hrJobTitle || "استشاري تقويم الأسنان");
        if (s.currentBinding.hrDepartment && s.currentBinding.hrDepartment in HR_DEPARTMENT_LABEL) {
          setDepartment(s.currentBinding.hrDepartment as HrDepartment);
        }
      } else {
        setStaffMode("create_or_update");
        setFullName(s.ownerDisplayName || "");
      }
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : "تعذّر تحميل حالة ربط المالك.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (!status || busy) return;
    setBusy(true);
    setSubmitError(null);
    try {
      const payload = {
        idempotencyKey: idempotencyKeyRef.current,
        expectedRevision: status.currentRevision,
        reason: reason.trim(),
        party:
          partyMode === "link_existing"
            ? {
                mode: "link_existing" as const,
                clinicianPartyId: Number(selectedPartyId),
                specialty: specialty.trim() || null,
              }
            : {
                mode: "create_new" as const,
                name: newPartyName.trim(),
                specialty: specialty.trim() || null,
                phone: partyPhone.trim() || null,
              },
        staff:
          staffMode === "link_existing"
            ? {
                mode: "link_existing" as const,
                staffId: Number(selectedStaffId),
                jobTitle: jobTitle.trim() || null,
              }
            : {
                mode: "create_or_update" as const,
                fullName: fullName.trim(),
                jobTitle: jobTitle.trim() || "استشاري تقويم الأسنان",
                department,
                phone: partyPhone.trim() || null,
                hireDate: hireDate || null,
              },
      };

      const res = await fetch("/api/owner/self-clinician-binding", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setSubmitError(data?.message ?? "تعذّر حفظ ربط المالك بملف الطبيب والموارد البشرية.");
        if (res.status === 409) {
          idempotencyKeyRef.current = makeIdempotencyKey();
          await loadStatus();
        }
        return;
      }

      const result = data as OwnerSelfClinicianBindingResult;
      setReceipt(result);
      idempotencyKeyRef.current = makeIdempotencyKey();
      setReason("");
      if (!result.requiresFreshLogin) {
        await loadStatus();
      }
    } catch {
      setSubmitError("تعذّر الاتصال بالخادم.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section
      className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-xs"
      data-testid="owner-self-clinician-binding-card"
    >
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-100 pb-3">
        <div className="flex items-start gap-2.5">
          <Stethoscope className="mt-0.5 h-5 w-5 shrink-0 text-brand-blue" />
          <div>
            <h2 className="text-sm font-black text-navy-950">
              ملف المالك كطبيب معالج وموارد بشرية (مسار المالك المحمي)
            </h2>
            <p className="mt-0.5 text-xs leading-relaxed text-slate-600">
              يربط حساب المالك المحمي بجهة الطبيب وملف الموارد البشرية بالمعرّفات الصريحة دون المساس بدور «المالك» أو صلاحياته الكاملة، ودون اختراع نسبة عمولة أو راتب افتراضي.
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={() => void loadStatus()}
          disabled={loading || busy}
          className="inline-flex min-h-9 items-center gap-1.5 rounded-xl border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-bold text-slate-700 hover:bg-slate-100 disabled:opacity-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
          تحديث
        </button>
      </div>

      {loading ? (
        <p className="py-4 text-center text-xs text-slate-500">
          جارٍ قراءة حالة ربط المالك بجهة الطبيب وملف الموارد البشرية…
        </p>
      ) : loadError ? (
        <div role="alert" className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-xs font-semibold text-red-800">
          {loadError}
        </div>
      ) : status ? (
        <>
          <div className="grid gap-3 text-xs sm:grid-cols-2">
            <div className="rounded-xl border border-slate-100 bg-slate-50 p-3">
              <p className="font-bold text-slate-500">جهة الطبيب السريرية المرتبطة حاليًا</p>
              <p className="mt-1 font-black text-navy-950" data-testid="owner-current-party-summary">
                {status.currentBinding.clinicianPartyId !== null
                  ? `#${status.currentBinding.clinicianPartyId} — ${status.currentBinding.clinicianPartyName || "طبيب"}`
                  : "غير مربوط بجهة طبيب بعد"}
              </p>
              {status.currentBinding.specialty ? (
                <p className="mt-0.5 text-[11px] text-slate-600">التخصص: {status.currentBinding.specialty}</p>
              ) : null}
            </div>
            <div className="rounded-xl border border-slate-100 bg-slate-50 p-3">
              <p className="font-bold text-slate-500">ملف الموارد البشرية المرتبط حاليًا</p>
              <p className="mt-1 font-black text-navy-950" data-testid="owner-current-staff-summary">
                {status.currentBinding.hrStaffId !== null
                  ? `#${status.currentBinding.hrStaffId} — ${status.currentBinding.hrFullName || "—"} (${status.currentBinding.hrJobTitle || "طبيب"})`
                  : "لا يوجد ملف موارد بشرية مربوط بعد"}
              </p>
              {status.currentBinding.hrStaffId !== null ? (
                <p className="mt-0.5 text-[11px] text-slate-600">
                  مراجعة الهوية #{status.currentBinding.identityRevision} · التعاقد:{" "}
                  {status.currentBinding.hrContractKind === "unspecified"
                    ? "شروط غير موثّقة بعد (بلا راتب مفترض)"
                    : status.currentBinding.hrContractKind}
                </p>
              ) : null}
            </div>
          </div>

          {receipt ? (
            <div
              role="status"
              data-testid="owner-self-clinician-receipt"
              className="space-y-3 rounded-xl border border-emerald-200 bg-emerald-50 p-4 text-xs text-emerald-950"
            >
              <div className="flex items-start gap-2">
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-700" />
                <div className="space-y-1">
                  <p className="font-black">اكتمل ربط حساب المالك المحمي بنجاح</p>
                  <p className="leading-relaxed">{receipt.summaryAr}</p>
                  <p className="text-[11px] text-emerald-800">
                    جهة الطبيب: #{receipt.clinicianPartyId} · ملف الموارد البشرية: #{receipt.hrStaffId} · بقيت صفة «المالك» وكامل الصلاحيات دون أي تخفيض.
                  </p>
                </div>
              </div>
              {receipt.requiresFreshLogin ? (
                <a
                  href="/login"
                  onClick={() => setSession(null)}
                  className="inline-flex min-h-10 items-center rounded-xl bg-navy-900 px-4 py-2 text-xs font-bold text-white hover:bg-navy-800"
                >
                  تسجيل الدخول من جديد لتحديث بصمة الجلسة
                </a>
              ) : (
                <div className="flex flex-wrap gap-2">
                  <Link
                    href="/hr"
                    className="inline-flex min-h-10 items-center rounded-xl bg-navy-900 px-4 py-2 text-xs font-bold text-white hover:bg-navy-800"
                  >
                    فتح الموارد البشرية
                  </Link>
                  <button
                    type="button"
                    onClick={() => setReceipt(null)}
                    className="inline-flex min-h-10 items-center rounded-xl border border-emerald-300 bg-white px-4 py-2 text-xs font-bold text-emerald-900 hover:bg-emerald-100"
                  >
                    تعديل الربط
                  </button>
                </div>
              )}
            </div>
          ) : (
            <form onSubmit={handleSubmit} className="space-y-4">
              {submitError ? (
                <div role="alert" className="rounded-xl border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs font-semibold text-red-800">
                  {submitError}
                </div>
              ) : null}

              <fieldset className="space-y-3 rounded-xl border border-slate-200 p-3.5">
                <legend className="px-1.5 text-xs font-black text-navy-950">
                  1) جهة الطبيب السريرية (بالمعرّف الصريح — لا مطابقة بالاسم)
                </legend>
                <div className="flex flex-wrap gap-4 text-xs font-semibold">
                  <label className="flex items-center gap-1.5">
                    <input
                      type="radio"
                      name="ownerPartyMode"
                      checked={partyMode === "link_existing"}
                      onChange={() => setPartyMode("link_existing")}
                    />
                    ربط جهة طبيب قائمة بالمعرّف
                  </label>
                  <label className="flex items-center gap-1.5">
                    <input
                      type="radio"
                      name="ownerPartyMode"
                      checked={partyMode === "create_new"}
                      onChange={() => setPartyMode("create_new")}
                    />
                    إنشاء جهة طبيب جديدة (بلا عمولة افتراضية)
                  </label>
                </div>

                {partyMode === "link_existing" ? (
                  <div className="grid gap-3 sm:grid-cols-2">
                    <label className="grid gap-1 text-xs font-bold text-slate-700">
                      جهة الطبيب القائمة *
                      <select
                        value={selectedPartyId}
                        onChange={(e) => setSelectedPartyId(e.target.value)}
                        required
                        className="min-h-10 rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs font-normal"
                      >
                        <option value="">— اختر جهة الطبيب بالمعرّف —</option>
                        {status.availableDoctorParties.map((p) => (
                          <option key={p.id} value={p.id} disabled={!p.selectableForOwner}>
                            جهة #{p.id} — {p.name}
                            {!p.selectableForOwner ? " (مرتبطة بحساب/ملف آخر)" : ""}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="grid gap-1 text-xs font-bold text-slate-700">
                      التخصص السريري
                      <input
                        value={specialty}
                        onChange={(e) => setSpecialty(e.target.value)}
                        placeholder="تقويم الأسنان"
                        className="min-h-10 rounded-xl border border-slate-300 px-3 py-2 text-xs font-normal"
                      />
                    </label>
                  </div>
                ) : (
                  <div className="grid gap-3 sm:grid-cols-3">
                    <label className="grid gap-1 text-xs font-bold text-slate-700">
                      اسم جهة الطبيب *
                      <input
                        value={newPartyName}
                        onChange={(e) => setNewPartyName(e.target.value)}
                        required
                        minLength={2}
                        maxLength={120}
                        placeholder="الاسم المهني للطبيب المالك"
                        className="min-h-10 rounded-xl border border-slate-300 px-3 py-2 text-xs font-normal"
                      />
                    </label>
                    <label className="grid gap-1 text-xs font-bold text-slate-700">
                      التخصص السريري
                      <input
                        value={specialty}
                        onChange={(e) => setSpecialty(e.target.value)}
                        placeholder="تقويم الأسنان"
                        className="min-h-10 rounded-xl border border-slate-300 px-3 py-2 text-xs font-normal"
                      />
                    </label>
                    <label className="grid gap-1 text-xs font-bold text-slate-700">
                      هاتف مهني (اختياري)
                      <input
                        value={partyPhone}
                        onChange={(e) => setPartyPhone(e.target.value)}
                        dir="ltr"
                        className="min-h-10 rounded-xl border border-slate-300 px-3 py-2 text-xs font-normal"
                      />
                    </label>
                  </div>
                )}
              </fieldset>

              <fieldset className="space-y-3 rounded-xl border border-slate-200 p-3.5">
                <legend className="px-1.5 text-xs font-black text-navy-950">
                  2) ملف العمل في الموارد البشرية (ملف واحد فقط للمالك، بلا راتب مفترض)
                </legend>
                {status.currentBinding.hrStaffId === null && status.availableOwnerStaffCandidates.length > 0 ? (
                  <div className="flex flex-wrap gap-4 text-xs font-semibold">
                    <label className="flex items-center gap-1.5">
                      <input
                        type="radio"
                        name="ownerStaffMode"
                        checked={staffMode === "create_or_update"}
                        onChange={() => setStaffMode("create_or_update")}
                      />
                      إنشاء ملف موارد بشرية جديد للمالك
                    </label>
                    <label className="flex items-center gap-1.5">
                      <input
                        type="radio"
                        name="ownerStaffMode"
                        checked={staffMode === "link_existing"}
                        onChange={() => setStaffMode("link_existing")}
                      />
                      ربط ملف موارد بشرية قائم غير مربوط بحساب آخر
                    </label>
                  </div>
                ) : null}

                {staffMode === "link_existing" && status.currentBinding.hrStaffId === null ? (
                  <div className="grid gap-3 sm:grid-cols-2">
                    <label className="grid gap-1 text-xs font-bold text-slate-700">
                      ملف الموارد البشرية القائم *
                      <select
                        value={selectedStaffId}
                        onChange={(e) => setSelectedStaffId(e.target.value)}
                        required
                        className="min-h-10 rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs font-normal"
                      >
                        <option value="">— اختر ملف HR بالمعرّف —</option>
                        {status.availableOwnerStaffCandidates.map((st) => (
                          <option key={st.id} value={st.id}>
                            ملف #{st.id} — {st.fullName} ({st.jobTitle || st.department})
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="grid gap-1 text-xs font-bold text-slate-700">
                      تحديث المسمّى الوظيفي (اختياري)
                      <input
                        value={jobTitle}
                        onChange={(e) => setJobTitle(e.target.value)}
                        placeholder="استشاري تقويم الأسنان"
                        className="min-h-10 rounded-xl border border-slate-300 px-3 py-2 text-xs font-normal"
                      />
                    </label>
                  </div>
                ) : (
                  <div className="grid gap-3 sm:grid-cols-2">
                    <label className="grid gap-1 text-xs font-bold text-slate-700">
                      الاسم الكامل في الموارد البشرية *
                      <input
                        value={fullName}
                        onChange={(e) => setFullName(e.target.value)}
                        required
                        minLength={2}
                        maxLength={120}
                        className="min-h-10 rounded-xl border border-slate-300 px-3 py-2 text-xs font-normal"
                      />
                    </label>
                    <label className="grid gap-1 text-xs font-bold text-slate-700">
                      المسمّى الوظيفي
                      <input
                        value={jobTitle}
                        onChange={(e) => setJobTitle(e.target.value)}
                        placeholder="استشاري تقويم الأسنان"
                        className="min-h-10 rounded-xl border border-slate-300 px-3 py-2 text-xs font-normal"
                      />
                    </label>
                    <label className="grid gap-1 text-xs font-bold text-slate-700">
                      القسم
                      <select
                        value={department}
                        onChange={(e) => setDepartment(e.target.value as HrDepartment)}
                        className="min-h-10 rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs font-normal"
                      >
                        {(Object.keys(HR_DEPARTMENT_LABEL) as HrDepartment[]).map((dep) => (
                          <option key={dep} value={dep}>
                            {HR_DEPARTMENT_LABEL[dep]}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="grid gap-1 text-xs font-bold text-slate-700">
                      تاريخ المباشرة (اختياري)
                      <input
                        type="date"
                        value={hireDate}
                        onChange={(e) => setHireDate(e.target.value)}
                        className="min-h-10 rounded-xl border border-slate-300 px-3 py-2 text-xs font-normal ltr-nums"
                      />
                    </label>
                  </div>
                )}
              </fieldset>

              <div>
                <label className="grid gap-1 text-xs font-bold text-slate-700">
                  سبب الربط التوثيقي في سجل التدقيق *
                  <input
                    value={reason}
                    onChange={(e) => setReason(e.target.value)}
                    required
                    minLength={3}
                    maxLength={500}
                    placeholder="توثيق ربط حساب المالك المحمي بصفته استشاري تقويم الأسنان في المركز"
                    className="min-h-10 rounded-xl border border-slate-300 px-3 py-2 text-xs font-normal"
                  />
                </label>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                <span className="text-[11px] text-slate-500">
                  لا يتغيّر دور «المالك» ولا تُنشأ قاعدة عمولة أو راتب افتراضي.
                </span>
                <button
                  type="submit"
                  disabled={
                    busy
                    || reason.trim().length < 3
                    || (partyMode === "link_existing" ? !selectedPartyId : newPartyName.trim().length < 2)
                    || (staffMode === "link_existing" && status.currentBinding.hrStaffId === null
                      ? !selectedStaffId
                      : fullName.trim().length < 2)
                  }
                  className="inline-flex min-h-11 items-center gap-1.5 rounded-xl bg-navy-900 px-5 py-2 text-xs font-black text-white transition hover:bg-navy-800 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <UserCheck className="h-4 w-4" />
                  {busy ? "جارٍ حفظ الربط الذرّي…" : "اعتماد وربط المالك كطبيب وملف HR"}
                </button>
              </div>
            </form>
          )}
        </>
      ) : null}
    </section>
  );
}
