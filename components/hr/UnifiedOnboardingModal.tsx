"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Modal } from "@/components/Modal";
import { CLINIC_ZONE_FALLBACK } from "@/lib/clinicZone";
import { clinicDateString } from "@/lib/schedule";
import {
  HR_CONTRACT_KIND_LABEL,
  HR_DEPARTMENT_LABEL,
  HR_SALARY_PERIOD_LABEL,
  type HrContractKind,
  type HrDepartment,
  type HrSalaryPeriod,
} from "@/lib/hr-shared";
import { CURRENCIES, CURRENCY_SHORT, parseAmount, type Currency } from "@/lib/money";
import { ROLES, ROLE_LABEL, type Role } from "@/lib/roles";
import { PRESET_BRANCHES, PRESET_SPECIALTIES, type CommissionBasis } from "@/lib/doctor-permissions";
import type {
  HrOnboardingCatalog,
  HrOnboardingCommitResult,
  HrOnboardingPlanPreview,
  OnboardingPersonKind,
} from "@/lib/hr-unified-onboarding";

/** يتطلب العقد راتبًا فقط عند نوع «راتب» أو «راتب ونسبة»، لا في «نسبة» أو «شروط التعاقد غير موثقة». */
export function contractKindRequiresSalary(kind: HrContractKind): boolean {
  return kind === "salary" || kind === "salary_commission";
}

function makeIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `onb-${crypto.randomUUID()}`;
  }
  return `onb-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

const WEEKDAYS: ReadonlyArray<{ readonly day: number; readonly label: string }> = [
  { day: 6, label: "السبت" },
  { day: 0, label: "الأحد" },
  { day: 1, label: "الإثنين" },
  { day: 2, label: "الثلاثاء" },
  { day: 3, label: "الأربعاء" },
  { day: 4, label: "الخميس" },
  { day: 5, label: "الجمعة" },
];

export function UnifiedOnboardingModal({
  onClose,
  onCompleted,
}: {
  onClose: () => void;
  onCompleted: (receipt: HrOnboardingCommitResult) => void;
}) {
  const [catalog, setCatalog] = useState<HrOnboardingCatalog | null>(null);
  const [loadingCatalog, setLoadingCatalog] = useState(true);
  const [catalogError, setCatalogError] = useState<string | null>(null);

  const [personKind, setPersonKind] = useState<OnboardingPersonKind>("doctor");
  const [staffMode, setStaffMode] = useState<"create_new" | "use_existing">("create_new");
  const [existingStaffId, setExistingStaffId] = useState<string>("");
  const [fullName, setFullName] = useState("");
  const [jobTitle, setJobTitle] = useState("طبيب أسنان");
  const [department, setDepartment] = useState<HrDepartment>("doctors");
  const [phone, setPhone] = useState("");
  const [hireDate, setHireDate] = useState(() => clinicDateString(new Date(), CLINIC_ZONE_FALLBACK));
  const [contractKind, setContractKind] = useState<HrContractKind>("commission");
  const [salaryAmount, setSalaryAmount] = useState("");
  const [salaryCurrency, setSalaryCurrency] = useState<Currency>("YER");
  const [salaryPeriod, setSalaryPeriod] = useState<HrSalaryPeriod>("monthly");
  const [salaryEffectiveOn, setSalaryEffectiveOn] = useState(() => clinicDateString(new Date(), CLINIC_ZONE_FALLBACK));

  const [accountMode, setAccountMode] = useState<"none" | "link_existing" | "create_new">("create_new");
  const [existingUserId, setExistingUserId] = useState<string>("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [role, setRole] = useState<Role>("doctor");
  const [specialty, setSpecialty] = useState<string>(PRESET_SPECIALTIES[0]);
  const [branch, setBranch] = useState<string>(PRESET_BRANCHES[0]);

  const [partyMode, setPartyMode] = useState<"none" | "link_existing" | "create_new">("create_new");
  const [existingPartyId, setExistingPartyId] = useState<string>("");
  const [partyName, setPartyName] = useState("");
  const [commissionPercent, setCommissionPercent] = useState("35");
  const [commissionBasis, setCommissionBasis] = useState<CommissionBasis>("collected_cash");
  const [confirmNewParty, setConfirmNewParty] = useState(false);

  const [includeSchedule, setIncludeSchedule] = useState(true);
  const [shiftStartTime, setShiftStartTime] = useState("09:00");
  const [shiftEndTime, setShiftEndTime] = useState("17:00");
  const [workingDays, setWorkingDays] = useState<number[]>([6, 0, 1, 2, 3, 4]);
  const [scheduleEffectiveFrom, setScheduleEffectiveFrom] = useState(() => clinicDateString(new Date(), CLINIC_ZONE_FALLBACK));

  const [reason, setReason] = useState("");
  const [preview, setPreview] = useState<HrOnboardingPlanPreview | null>(null);
  const [confirmedPlan, setConfirmedPlan] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<HrOnboardingCommitResult | null>(null);

  const idempotencyKeyRef = useRef<string>(makeIdempotencyKey());

  const loadCatalog = useCallback(async () => {
    setLoadingCatalog(true);
    setCatalogError(null);
    try {
      const res = await fetch("/api/hr/onboarding", { cache: "no-store" });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        throw new Error(data?.message ?? "تعذّر تحميل دليل السجلات القائمة.");
      }
      const cat = data as HrOnboardingCatalog;
      setCatalog(cat);
      if ((cat.b2AccountCreateReserved || cat.canCreateAccounts === false) && accountMode === "create_new") {
        setAccountMode("none");
      }
    } catch (err) {
      setCatalogError(err instanceof Error ? err.message : "تعذّر تحميل دليل السجلات القائمة.");
    } finally {
      setLoadingCatalog(false);
    }
  }, [accountMode]);

  useEffect(() => {
    void loadCatalog();
  }, [loadCatalog]);

  const invalidatePreview = useCallback(() => {
    setPreview(null);
    setConfirmedPlan(false);
    idempotencyKeyRef.current = makeIdempotencyKey();
  }, []);

  const switchPersonKind = (next: OnboardingPersonKind) => {
    if (next === personKind) return;
    setPersonKind(next);
    if (next === "doctor") {
      setDepartment("doctors");
      setJobTitle("طبيب أسنان");
      setContractKind("commission");
      setRole("doctor");
      setAccountMode(
        catalog?.b2AccountCreateReserved || catalog?.canCreateAccounts === false ? "none" : "create_new",
      );
      setPartyMode("create_new");
      setIncludeSchedule(true);
    } else {
      setDepartment("secretariat");
      setJobTitle("موظف استقبال");
      setContractKind("salary");
      setRole("reception");
      setAccountMode("none");
      setPartyMode("none");
      setIncludeSchedule(false);
    }
    invalidatePreview();
  };

  const selectedExistingStaff = useMemo(
    () => catalog?.staff.find((s) => String(s.id) === existingStaffId) ?? null,
    [catalog, existingStaffId],
  );

  const buildPayload = (): Record<string, unknown> | { validationError: string } => {
    let staffBlock: Record<string, unknown>;
    if (staffMode === "use_existing") {
      if (!existingStaffId) return { validationError: "اختر ملف الموظف القائم من القائمة بالمعرّف." };
      staffBlock = { mode: "use_existing", staffId: Number(existingStaffId) };
    } else {
      if (fullName.trim().length < 2) {
        return { validationError: "أدخل الاسم الكامل للموظف أو الطبيب (حرفان على الأقل)." };
      }
      staffBlock = {
        mode: "create_new",
        fullName: fullName.trim(),
        jobTitle: jobTitle.trim(),
        department,
        phone: phone.trim() || null,
        hireDate: hireDate || null,
        contractKind,
      };
      if (contractKindRequiresSalary(contractKind)) {
        const minor = parseAmount(salaryAmount.trim(), salaryCurrency);
        if (minor === null || minor <= 0) {
          return {
            validationError: `أدخل مبلغ الراتب الصحيح بعملة ${CURRENCY_SHORT[salaryCurrency]}.`,
          };
        }
        if (!salaryEffectiveOn) {
          return { validationError: "اختر تاريخ سريان الراتب." };
        }
        staffBlock.salaryAmountMinor = minor;
        staffBlock.salaryCurrency = salaryCurrency;
        staffBlock.salaryPeriod = salaryPeriod;
        staffBlock.salaryEffectiveOn = salaryEffectiveOn;
      }
    }

    let accountBlock: Record<string, unknown>;
    if (accountMode === "none") {
      accountBlock = { mode: "none" };
    } else if (accountMode === "link_existing") {
      if (!existingUserId) return { validationError: "اختر حساب الدخول الموجود بالمعرّف." };
      accountBlock = { mode: "link_existing", userId: Number(existingUserId) };
    } else {
      accountBlock = {
        mode: "create_new",
        username: username.trim(),
        displayName: (staffMode === "create_new" ? fullName.trim() : selectedExistingStaff?.fullName) || username.trim(),
        password,
        role: personKind === "doctor" ? "doctor" : role,
        specialty: personKind === "doctor" ? specialty.trim() || null : null,
        branch: branch.trim() || null,
      };
    }

    let partyBlock: Record<string, unknown>;
    if (partyMode === "none") {
      partyBlock = { mode: "none" };
    } else if (partyMode === "link_existing") {
      if (!existingPartyId) return { validationError: "اختر الجهة القائمة بالمعرّف الصريح." };
      partyBlock = { mode: "link_existing", partyId: Number(existingPartyId) };
    } else {
      partyBlock = {
        mode: "create_new",
        name:
          partyName.trim()
          || (staffMode === "create_new" ? fullName.trim() : selectedExistingStaff?.fullName ?? null),
        kind: personKind === "doctor" ? "doctor" : "employee",
        phone: phone.trim() || null,
        commissionPercent: personKind === "doctor" ? Number(commissionPercent) || 0 : 0,
        commissionBasis,
        confirmNewParty,
      };
    }

    const scheduleBlock =
      includeSchedule
        ? {
            shiftStartTime,
            shiftEndTime,
            workingDays,
            effectiveFrom: scheduleEffectiveFrom,
          }
        : null;

    return {
      personKind,
      staff: staffBlock,
      account: accountBlock,
      party: partyBlock,
      schedule: scheduleBlock,
      reason: reason.trim(),
    };
  };

  const runPreview = async () => {
    const built = buildPayload();
    if ("validationError" in built && typeof built.validationError === "string") {
      setError(built.validationError);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/hr/onboarding", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...built, mode: "preview" }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        throw new Error(data?.message ?? "تعذّر معاينة خطة الإنشاء والربط.");
      }
      setPreview(data as HrOnboardingPlanPreview);
      setConfirmedPlan(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "تعذّر معاينة خطة الإنشاء والربط.");
    } finally {
      setBusy(false);
    }
  };

  const runCommit = async () => {
    if (!preview || !preview.readyToCommit || !confirmedPlan) return;
    const built = buildPayload();
    if ("validationError" in built && typeof built.validationError === "string") {
      setError(built.validationError);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/hr/onboarding", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...built,
          mode: "commit",
          idempotencyKey: idempotencyKeyRef.current,
          confirmedPlan: true,
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        throw new Error(data?.message ?? "تعذّر تنفيذ خطة التسجيل والربط الموحّد.");
      }
      const committed = data as HrOnboardingCommitResult;
      setReceipt(committed);
      onCompleted(committed);
    } catch (err) {
      setError(err instanceof Error ? err.message : "تعذّر تنفيذ خطة التسجيل والربط الموحّد.");
    } finally {
      setBusy(false);
    }
  };

  const toggleWorkingDay = (day: number) => {
    setWorkingDays((prev) =>
      prev.includes(day) ? prev.filter((d) => d !== day) : [...prev, day],
    );
    invalidatePreview();
  };

  const matchingPartyCandidates = useMemo(
    () =>
      (catalog?.parties ?? []).filter((p) =>
        personKind === "doctor" ? p.kind === "doctor" : p.kind === "employee",
      ),
    [catalog, personKind],
  );

  return (
    <Modal onClose={onClose} label="إضافة موظف / طبيب (المسار الموحّد)" alignTop>
      <div
        data-testid="unified-onboarding-modal"
        className="mx-auto w-full max-w-3xl rounded-2xl bg-white p-5 shadow-raised"
        dir="rtl"
      >
        <div className="mb-4 flex flex-wrap items-start justify-between gap-2 border-b border-navy-100 pb-3">
          <div>
            <h2 className="text-lg font-bold text-navy-900">إضافة موظف / طبيب (المسار الموحّد)</h2>
            <p className="mt-1 text-xs leading-6 text-navy-600">
              ملف الموارد البشرية هو نقطة البداية: يربط السجلات الموجودة بالمعرّف الصريح وينشئ الناقص فقط في معاملة واحدة، بلا مطابقة أسماء تلقائية.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg px-2.5 py-1 text-xs font-bold text-navy-500 hover:bg-navy-50"
          >
            إغلاق ✕
          </button>
        </div>

        {loadingCatalog ? (
          <p className="py-8 text-center text-sm text-navy-500">جارٍ فحص السجلات القائمة وحالة الحوكمة…</p>
        ) : catalogError ? (
          <div role="alert" className="rounded-xl border border-danger-200 bg-danger-50 p-4 text-sm text-danger-700">
            {catalogError}
          </div>
        ) : receipt ? (
          <div data-testid="unified-onboarding-receipt" className="space-y-4">
            <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-4 text-sm text-emerald-950">
              <p className="font-bold">✓ اكتملت العملية الموحّدة بنجاح</p>
              <p className="mt-1">{receipt.summaryAr}</p>
              <ul className="mt-2 space-y-1 text-xs">
                <li>ملف الموارد البشرية: #{receipt.staffId} (مراجعة الهوية #{receipt.identityRevision})</li>
                <li>حساب الدخول: {receipt.userId !== null ? `#${receipt.userId}` : "بلا حساب دخول"}</li>
                <li>الجهة المالية/السريرية: {receipt.partyId !== null ? `#${receipt.partyId}` : "تتبع العقد والاستحقاق"}</li>
                {receipt.scheduleId !== null && <li>جدول الدوام الأولي: #{receipt.scheduleId}</li>}
              </ul>
            </div>
            <div className="flex justify-end">
              <button
                type="button"
                onClick={onClose}
                className="rounded-xl bg-navy-900 px-5 py-2 text-sm font-bold text-white"
              >
                تم
              </button>
            </div>
          </div>
        ) : (
          <div className="space-y-4 text-sm">
            {catalog?.b2AccountCreateReserved && (
              <div
                role="status"
                className="rounded-xl border border-amber-300 bg-amber-50 p-3 text-xs leading-6 text-amber-950"
              >
                <strong>حراسة B2 مفعّلة في وضع الهوية القانونية:</strong> إنشاء حساب دخول جديد محجوز لمسار التسجيل المعماري (B2). يمكنك من هنا إنشاء ملف الموارد البشرية والجهة السريرية/المالية ومعاينة وربط الحسابات الموجودة بالمعرّف الصريح دون تجاوز الحراسة.
              </div>
            )}

            {catalog?.canCreateAdminAccounts && (
              <div
                role="note"
                data-testid="owner-self-binding-notice"
                className="rounded-xl border border-blue-200 bg-blue-50/80 p-3 text-xs leading-6 text-navy-950"
              >
                <strong>حساب المالك المحمي (الطبيب المالك):</strong> حساب المالك معزول أمنيًا عن مسار تسجيل الطاقم العام حفاظًا على الملكية. لربط حسابك الشخصي كطبيب معالج وملف موارد بشرية دون المساس بصلاحيات المالك، افتح{" "}
                <a href="/settings/owner-setup" className="font-black text-brand-blue underline hover:text-navy-900">
                  ربط المالك بملف الطبيب والموارد البشرية
                </a>
                .
              </div>
            )}

            {/* Person Kind Switch */}
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                data-testid="onboarding-kind-doctor"
                onClick={() => switchPersonKind("doctor")}
                className={`rounded-xl border px-3 py-2.5 text-sm font-bold transition-colors ${
                  personKind === "doctor"
                    ? "border-navy-900 bg-navy-900 text-white"
                    : "border-navy-200 bg-white text-navy-700 hover:bg-navy-50"
                }`}
              >
                طبيب (ملف + جهة سريرية/عمولة + حساب)
              </button>
              <button
                type="button"
                data-testid="onboarding-kind-staff"
                onClick={() => switchPersonKind("staff")}
                className={`rounded-xl border px-3 py-2.5 text-sm font-bold transition-colors ${
                  personKind === "staff"
                    ? "border-navy-900 bg-navy-900 text-white"
                    : "border-navy-200 bg-white text-navy-700 hover:bg-navy-50"
                }`}
              >
                مساعد / استقبال / موظف (الحساب اختياري)
              </button>
            </div>

            {/* Step A: HR Staff Profile */}
            <fieldset className="rounded-xl border border-navy-100 p-3.5">
              <legend className="px-1.5 text-xs font-bold text-navy-900">1) ملف العمل في الموارد البشرية (نقطة البداية)</legend>
              <div className="mb-3 flex flex-wrap gap-3 text-xs font-semibold">
                <label className="flex items-center gap-1.5">
                  <input
                    type="radio"
                    name="staffMode"
                    checked={staffMode === "create_new"}
                    onChange={() => {
                      setStaffMode("create_new");
                      invalidatePreview();
                    }}
                  />
                  إنشاء ملف HR جديد (ملف ناقص)
                </label>
                <label className="flex items-center gap-1.5">
                  <input
                    type="radio"
                    name="staffMode"
                    checked={staffMode === "use_existing"}
                    onChange={() => {
                      setStaffMode("use_existing");
                      invalidatePreview();
                    }}
                  />
                  استخدام ملف HR موجود وإكمال/ربط الناقص
                </label>
              </div>

              {staffMode === "use_existing" ? (
                <div className="space-y-2">
                  <select
                    aria-label="ملف الموظف القائم"
                    value={existingStaffId}
                    onChange={(e) => {
                      setExistingStaffId(e.target.value);
                      invalidatePreview();
                    }}
                    className="w-full rounded-xl border border-navy-200 bg-white px-3 py-2 text-sm"
                  >
                    <option value="">— اختر ملف الموارد البشرية بالمعرّف —</option>
                    {(catalog?.staff ?? []).map((s) => (
                      <option key={s.id} value={s.id}>
                        ملف #{s.id} — {s.fullName} ({s.jobTitle || HR_DEPARTMENT_LABEL[s.department as HrDepartment] || s.department})
                        {s.linkedUserIds.length ? ` · حساب #${s.linkedUserIds.join(",#")}` : " · بلا حساب"}
                        {s.linkedPartyId ? ` · جهة #${s.linkedPartyId}` : " · بلا جهة"}
                      </option>
                    ))}
                  </select>
                  {selectedExistingStaff && (
                    <div className="rounded-lg bg-navy-50 p-2.5 text-xs text-navy-800">
                      الحالة الحالية للملف #{selectedExistingStaff.id}:{" "}
                      <strong>
                        {selectedExistingStaff.linkedUserIds.length > 0
                          ? `مرتبط بالحساب #${selectedExistingStaff.linkedUserIds.join(", #")}`
                          : "حساب الدخول ناقص"}
                      </strong>
                      {" · "}
                      <strong>
                        {selectedExistingStaff.linkedPartyId !== null
                          ? `مرتبط بالجهة #${selectedExistingStaff.linkedPartyId}`
                          : "الجهة السريرية/المالية ناقصة"}
                      </strong>
                    </div>
                  )}
                </div>
              ) : (
                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="grid gap-1 text-xs font-semibold text-navy-800">
                    الاسم الكامل *
                    <input
                      aria-label="الاسم الكامل للموظف أو الطبيب"
                      value={fullName}
                      onChange={(e) => {
                        setFullName(e.target.value);
                        invalidatePreview();
                      }}
                      className="rounded-xl border border-navy-200 px-3 py-2 text-sm font-normal"
                      placeholder={personKind === "doctor" ? "د. سالم عبدالله" : "أروى محمد"}
                    />
                  </label>
                  <label className="grid gap-1 text-xs font-semibold text-navy-800">
                    المسمّى الوظيفي
                    <input
                      value={jobTitle}
                      onChange={(e) => {
                        setJobTitle(e.target.value);
                        invalidatePreview();
                      }}
                      className="rounded-xl border border-navy-200 px-3 py-2 text-sm font-normal"
                    />
                  </label>
                  <label className="grid gap-1 text-xs font-semibold text-navy-800">
                    القسم
                    <select
                      value={department}
                      onChange={(e) => {
                        setDepartment(e.target.value as HrDepartment);
                        invalidatePreview();
                      }}
                      className="rounded-xl border border-navy-200 bg-white px-3 py-2 text-sm font-normal"
                    >
                      {(Object.keys(HR_DEPARTMENT_LABEL) as HrDepartment[]).map((dep) => (
                        <option key={dep} value={dep}>
                          {HR_DEPARTMENT_LABEL[dep]}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="grid gap-1 text-xs font-semibold text-navy-800">
                    تاريخ الالتحاق
                    <input
                      type="date"
                      value={hireDate}
                      onChange={(e) => {
                        setHireDate(e.target.value);
                        invalidatePreview();
                      }}
                      className="rounded-xl border border-navy-200 px-3 py-2 text-sm font-normal ltr-nums"
                    />
                  </label>
                  <label className="grid gap-1 text-xs font-semibold text-navy-800">
                    الهاتف
                    <input
                      value={phone}
                      onChange={(e) => {
                        setPhone(e.target.value);
                        invalidatePreview();
                      }}
                      dir="ltr"
                      className="rounded-xl border border-navy-200 px-3 py-2 text-sm font-normal"
                    />
                  </label>
                  <label className="grid gap-1 text-xs font-semibold text-navy-800">
                    نوع التعاقد
                    <select
                      value={contractKind}
                      onChange={(e) => {
                        setContractKind(e.target.value as HrContractKind);
                        invalidatePreview();
                      }}
                      className="rounded-xl border border-navy-200 bg-white px-3 py-2 text-sm font-normal"
                    >
                      {(Object.keys(HR_CONTRACT_KIND_LABEL) as HrContractKind[]).map((k) => (
                        <option key={k} value={k}>
                          {HR_CONTRACT_KIND_LABEL[k]}
                        </option>
                      ))}
                    </select>
                  </label>

                  {contractKindRequiresSalary(contractKind) && (
                    <div className="grid gap-2 sm:col-span-2 sm:grid-cols-4">
                      <label className="grid gap-1 text-xs font-semibold text-navy-800">
                        مبلغ الراتب ({CURRENCY_SHORT[salaryCurrency]})
                        <input
                          value={salaryAmount}
                          onChange={(e) => {
                            setSalaryAmount(e.target.value);
                            invalidatePreview();
                          }}
                          dir="ltr"
                          inputMode="decimal"
                          placeholder="150000"
                          className="rounded-xl border border-navy-200 px-3 py-1.5 text-sm font-normal"
                        />
                      </label>
                      <label className="grid gap-1 text-xs font-semibold text-navy-800">
                        العملة
                        <select
                          value={salaryCurrency}
                          onChange={(e) => {
                            setSalaryCurrency(e.target.value as Currency);
                            invalidatePreview();
                          }}
                          className="rounded-xl border border-navy-200 bg-white px-3 py-1.5 text-sm font-normal"
                        >
                          {CURRENCIES.map((c) => (
                            <option key={c} value={c}>
                              {c}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="grid gap-1 text-xs font-semibold text-navy-800">
                        الدورية
                        <select
                          value={salaryPeriod}
                          onChange={(e) => {
                            setSalaryPeriod(e.target.value as HrSalaryPeriod);
                            invalidatePreview();
                          }}
                          className="rounded-xl border border-navy-200 bg-white px-3 py-1.5 text-sm font-normal"
                        >
                          {(Object.keys(HR_SALARY_PERIOD_LABEL) as HrSalaryPeriod[]).map((p) => (
                            <option key={p} value={p}>
                              {HR_SALARY_PERIOD_LABEL[p]}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="grid gap-1 text-xs font-semibold text-navy-800">
                        سريان الراتب
                        <input
                          type="date"
                          value={salaryEffectiveOn}
                          onChange={(e) => {
                            setSalaryEffectiveOn(e.target.value);
                            invalidatePreview();
                          }}
                          className="rounded-xl border border-navy-200 px-3 py-1.5 text-sm font-normal ltr-nums"
                        />
                      </label>
                    </div>
                  )}
                </div>
              )}
            </fieldset>

            {/* Step B: Login Account */}
            <fieldset className="rounded-xl border border-navy-100 p-3.5">
              <legend className="px-1.5 text-xs font-bold text-navy-900">2) حساب الدخول والصلاحيات</legend>
              <div className="mb-3 flex flex-wrap gap-3 text-xs font-semibold">
                <label className="flex items-center gap-1.5">
                  <input
                    type="radio"
                    name="accountMode"
                    checked={accountMode === "none"}
                    onChange={() => {
                      setAccountMode("none");
                      invalidatePreview();
                    }}
                  />
                  بلا حساب دخول الآن
                </label>
                <label className="flex items-center gap-1.5">
                  <input
                    type="radio"
                    name="accountMode"
                    checked={accountMode === "link_existing"}
                    onChange={() => {
                      setAccountMode("link_existing");
                      invalidatePreview();
                    }}
                  />
                  ربط حساب دخول موجود بالمعرّف
                </label>
                <label className="flex items-center gap-1.5">
                  <input
                    type="radio"
                    name="accountMode"
                    checked={accountMode === "create_new"}
                    disabled={Boolean(catalog?.b2AccountCreateReserved || catalog?.canCreateAccounts === false)}
                    onChange={() => {
                      setAccountMode("create_new");
                      invalidatePreview();
                    }}
                  />
                  إنشاء حساب دخول جديد{" "}
                  {catalog?.b2AccountCreateReserved
                    ? "(محجوز لـ B2)"
                    : catalog?.canCreateAccounts === false
                      ? "(يتطلب صلاحية إنشاء الحسابات)"
                      : ""}
                </label>
              </div>

              {accountMode === "link_existing" && (
                <select
                  aria-label="حساب الدخول الموجود"
                  value={existingUserId}
                  onChange={(e) => {
                    setExistingUserId(e.target.value);
                    invalidatePreview();
                  }}
                  className="w-full rounded-xl border border-navy-200 bg-white px-3 py-2 text-sm"
                >
                  <option value="">— اختر حساب الدخول بالمعرّف الصريح —</option>
                  {(catalog?.accounts ?? []).map((u) => (
                    <option
                      key={u.id}
                      value={u.id}
                      disabled={u.claimedByStaffId !== null || Boolean(u.isProtectedOwner)}
                    >
                      حساب #{u.id} — @{u.username} ({u.displayName}) · {ROLE_LABEL[u.role as Role] ?? u.role}
                      {u.partyId ? ` · جهة #${u.partyId}` : ""}
                      {u.isProtectedOwner ? " [حساب المالك المحمي]" : ""}
                      {u.claimedByStaffId ? ` [مرتبط بالملف #${u.claimedByStaffId}]` : ""}
                    </option>
                  ))}
                </select>
              )}

              {accountMode === "create_new" && (
                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="grid gap-1 text-xs font-semibold text-navy-800">
                    اسم الدخول (إنجليزية) *
                    <input
                      aria-label="اسم الدخول"
                      value={username}
                      onChange={(e) => {
                        setUsername(e.target.value);
                        invalidatePreview();
                      }}
                      dir="ltr"
                      placeholder="dr.salem"
                      className="rounded-xl border border-navy-200 px-3 py-2 text-sm font-normal"
                    />
                  </label>
                  <label className="grid gap-1 text-xs font-semibold text-navy-800">
                    كلمة المرور الأولية (8 أحرف فأكثر) *
                    <input
                      aria-label="كلمة المرور الأولية"
                      type="password"
                      value={password}
                      onChange={(e) => {
                        setPassword(e.target.value);
                        invalidatePreview();
                      }}
                      dir="ltr"
                      className="rounded-xl border border-navy-200 px-3 py-2 text-sm font-normal"
                    />
                  </label>
                  {personKind === "doctor" ? (
                    <label className="grid gap-1 text-xs font-semibold text-navy-800">
                      التخصص الطبي
                      <input
                        value={specialty}
                        onChange={(e) => {
                          setSpecialty(e.target.value);
                          invalidatePreview();
                        }}
                        className="rounded-xl border border-navy-200 px-3 py-2 text-sm font-normal"
                      />
                    </label>
                  ) : (
                    <label className="grid gap-1 text-xs font-semibold text-navy-800">
                      الدور المصرّح
                      <select
                        value={role}
                        onChange={(e) => {
                          setRole(e.target.value as Role);
                          invalidatePreview();
                        }}
                        className="rounded-xl border border-navy-200 bg-white px-3 py-2 text-sm font-normal"
                      >
                        {ROLES.filter(
                          (r) =>
                            r !== "doctor"
                            && (r !== "admin" || catalog?.canCreateAdminAccounts !== false),
                        ).map((r) => (
                          <option key={r} value={r}>
                            {ROLE_LABEL[r]}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                  <label className="grid gap-1 text-xs font-semibold text-navy-800">
                    الفرع
                    <select
                      value={branch}
                      onChange={(e) => {
                        setBranch(e.target.value);
                        invalidatePreview();
                      }}
                      className="rounded-xl border border-navy-200 bg-white px-3 py-2 text-sm font-normal"
                    >
                      {PRESET_BRANCHES.map((b) => (
                        <option key={b} value={b}>
                          {b}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
              )}
            </fieldset>

            {/* Step C: Clinical / Financial Party */}
            <fieldset className="rounded-xl border border-navy-100 p-3.5">
              <legend className="px-1.5 text-xs font-bold text-navy-900">
                3) الجهة {personKind === "doctor" ? "السريرية والمالية للطبيب" : "المالية للموظف"}
              </legend>
              <div className="mb-3 flex flex-wrap gap-3 text-xs font-semibold">
                {personKind !== "doctor" && (
                  <label className="flex items-center gap-1.5">
                    <input
                      type="radio"
                      name="partyMode"
                      checked={partyMode === "none"}
                      onChange={() => {
                        setPartyMode("none");
                        invalidatePreview();
                      }}
                    />
                    لا تنشئ جهة الآن (تتبع العقد والاستحقاق)
                  </label>
                )}
                {personKind === "doctor" && selectedExistingStaff?.linkedPartyId && (
                  <label className="flex items-center gap-1.5">
                    <input
                      type="radio"
                      name="partyMode"
                      checked={partyMode === "none"}
                      onChange={() => {
                        setPartyMode("none");
                        invalidatePreview();
                      }}
                    />
                    الإبقاء على جهة الطبيب المرتبطة (#{selectedExistingStaff.linkedPartyId})
                  </label>
                )}
                <label className="flex items-center gap-1.5">
                  <input
                    type="radio"
                    name="partyMode"
                    checked={partyMode === "link_existing"}
                    onChange={() => {
                      setPartyMode("link_existing");
                      invalidatePreview();
                    }}
                  />
                  ربط جهة قائمة بالمعرّف الصريح
                </label>
                <label className="flex items-center gap-1.5">
                  <input
                    type="radio"
                    name="partyMode"
                    checked={partyMode === "create_new"}
                    onChange={() => {
                      setPartyMode("create_new");
                      invalidatePreview();
                    }}
                  />
                  إنشاء جهة {personKind === "doctor" ? "طبيب" : "موظف"} جديدة
                </label>
              </div>

              {partyMode === "link_existing" && (
                <select
                  aria-label="الجهة القائمة بالمعرّف"
                  value={existingPartyId}
                  onChange={(e) => {
                    setExistingPartyId(e.target.value);
                    invalidatePreview();
                  }}
                  className="w-full rounded-xl border border-navy-200 bg-white px-3 py-2 text-sm"
                >
                  <option value="">— اختر الجهة بالمعرّف الصريح —</option>
                  {matchingPartyCandidates.map((p) => (
                    <option key={p.id} value={p.id} disabled={p.claimedByStaffId !== null}>
                      جهة #{p.id} — {p.name} ({p.kind === "doctor" ? "طبيب" : "موظف"})
                      {p.claimedByStaffId ? ` [مرتبطة بالملف #${p.claimedByStaffId}]` : ""}
                    </option>
                  ))}
                </select>
              )}

              {partyMode === "create_new" && (
                <div className="space-y-3">
                  <div className="grid gap-3 sm:grid-cols-3">
                    <label className="grid gap-1 text-xs font-semibold text-navy-800">
                      اسم الجهة (افتراضيًا نفس الاسم الكامل)
                      <input
                        value={partyName}
                        onChange={(e) => {
                          setPartyName(e.target.value);
                          invalidatePreview();
                        }}
                        placeholder={fullName || "اسم الجهة"}
                        className="rounded-xl border border-navy-200 px-3 py-1.5 text-sm font-normal"
                      />
                    </label>
                    {personKind === "doctor" && (
                      <>
                        <label className="grid gap-1 text-xs font-semibold text-navy-800">
                          نسبة العمولة العامة الأولية (%)
                          <input
                            type="number"
                            min={0}
                            max={100}
                            step="any"
                            value={commissionPercent}
                            onChange={(e) => {
                              setCommissionPercent(e.target.value);
                              invalidatePreview();
                            }}
                            dir="ltr"
                            className="rounded-xl border border-navy-200 px-3 py-1.5 text-sm font-normal"
                          />
                        </label>
                        <label className="grid gap-1 text-xs font-semibold text-navy-800">
                          أساس احتساب العمولة
                          <select
                            value={commissionBasis}
                            onChange={(e) => {
                              setCommissionBasis(e.target.value as CommissionBasis);
                              invalidatePreview();
                            }}
                            className="rounded-xl border border-navy-200 bg-white px-3 py-1.5 text-sm font-normal"
                          >
                            <option value="collected_cash">على التحصيل الفعلي</option>
                            <option value="invoiced">على الفوترة</option>
                          </select>
                        </label>
                      </>
                    )}
                  </div>
                  <label className="flex items-start gap-2 rounded-lg bg-navy-50 p-2.5 text-xs font-semibold text-navy-900">
                    <input
                      type="checkbox"
                      checked={confirmNewParty}
                      onChange={(e) => {
                        setConfirmNewParty(e.target.checked);
                        invalidatePreview();
                      }}
                    />
                    <span>
                      أؤكد أن هذه جهة {personKind === "doctor" ? "طبيب" : "موظف"} جديدة مستقلة وليست تكرارًا لجهة قائمة في الدليل المالي.
                    </span>
                  </label>
                </div>
              )}
            </fieldset>

            {/* Step D: Optional Initial Schedule */}
            {personKind === "doctor" && (
              <fieldset className="rounded-xl border border-navy-100 p-3.5">
                <legend className="px-1.5 text-xs font-bold text-navy-900">4) جدول الدوام وتوافر المواعيد</legend>
                <label className="mb-2 flex items-center gap-2 text-xs font-semibold text-navy-800">
                  <input
                    type="checkbox"
                    checked={includeSchedule}
                    onChange={(e) => {
                      setIncludeSchedule(e.target.checked);
                      invalidatePreview();
                    }}
                  />
                  إنشاء جدول دوام أولي لتمكين ظهور الطبيب في توافر المواعيد
                </label>
                {includeSchedule && (
                  <div className="space-y-2">
                    <div className="grid gap-2 sm:grid-cols-3">
                      <label className="grid gap-1 text-xs font-semibold text-navy-800">
                        بداية الدوام
                        <input
                          type="time"
                          value={shiftStartTime}
                          onChange={(e) => {
                            setShiftStartTime(e.target.value);
                            invalidatePreview();
                          }}
                          className="rounded-xl border border-navy-200 px-3 py-1.5 text-sm font-normal ltr-nums"
                        />
                      </label>
                      <label className="grid gap-1 text-xs font-semibold text-navy-800">
                        نهاية الدوام
                        <input
                          type="time"
                          value={shiftEndTime}
                          onChange={(e) => {
                            setShiftEndTime(e.target.value);
                            invalidatePreview();
                          }}
                          className="rounded-xl border border-navy-200 px-3 py-1.5 text-sm font-normal ltr-nums"
                        />
                      </label>
                      <label className="grid gap-1 text-xs font-semibold text-navy-800">
                        سريان الجدول
                        <input
                          type="date"
                          value={scheduleEffectiveFrom}
                          onChange={(e) => {
                            setScheduleEffectiveFrom(e.target.value);
                            invalidatePreview();
                          }}
                          className="rounded-xl border border-navy-200 px-3 py-1.5 text-sm font-normal ltr-nums"
                        />
                      </label>
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {WEEKDAYS.map((w) => (
                        <button
                          key={w.day}
                          type="button"
                          onClick={() => toggleWorkingDay(w.day)}
                          className={`rounded-lg border px-2.5 py-1 text-xs font-bold ${
                            workingDays.includes(w.day)
                              ? "border-brand-blue bg-brand-blue text-white"
                              : "border-navy-200 bg-white text-navy-600"
                          }`}
                        >
                          {w.label}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </fieldset>
            )}

            {/* Audit Reason */}
            <label className="grid gap-1 text-xs font-semibold text-navy-800">
              سبب التسجيل أو الربط (إلزامي ويُحفظ في سجل التدقيق) *
              <input
                aria-label="سبب التسجيل أو الربط"
                value={reason}
                onChange={(e) => {
                  setReason(e.target.value);
                  invalidatePreview();
                }}
                placeholder="مثال: تعيين طبيب تقويم جديد وربط حسابه وجهته السريرية"
                className="rounded-xl border border-navy-200 px-3 py-2 text-sm font-normal"
              />
            </label>

            {/* Plan Preview Box */}
            {preview && (
              <section
                data-testid="unified-onboarding-preview"
                aria-label="معاينة خطة الإنشاء والربط"
                className="space-y-3 rounded-xl border-2 border-navy-200 bg-navy-50/40 p-4"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-sm font-bold text-navy-900">معاينة خطة الإنشاء والربط قبل التأكيد</h3>
                  <span className="font-mono text-[11px] text-navy-500" dir="ltr">
                    plan:{preview.planDigest.slice(0, 12)}
                  </span>
                </div>

                <div className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-3">
                  <div className="rounded-lg border border-navy-100 bg-white p-2.5">
                    <span className="block text-navy-500">ملف الموارد البشرية</span>
                    <strong className="text-navy-900">
                      {preview.existingVsMissing.hasExistingStaff
                        ? "موجود (سيُستخدم)"
                        : "ناقص ← سيُنشأ ملف جديد"}
                    </strong>
                  </div>
                  <div className="rounded-lg border border-navy-100 bg-white p-2.5">
                    <span className="block text-navy-500">حساب الدخول</span>
                    <strong className="text-navy-900">
                      {preview.existingVsMissing.hasExistingAccount
                        ? "موجود (مرتبط / سيُربط)"
                        : preview.existingVsMissing.willCreateAccount
                          ? "ناقص ← سيُنشأ حساب جديد"
                          : "بلا حساب دخول"}
                    </strong>
                  </div>
                  <div className="rounded-lg border border-navy-100 bg-white p-2.5">
                    <span className="block text-navy-500">الجهة السريرية/المالية</span>
                    <strong className="text-navy-900">
                      {preview.existingVsMissing.hasExistingParty
                        ? "موجودة (مرتبطة / ستُربط)"
                        : preview.existingVsMissing.willCreateParty
                          ? "ناقصة ← ستُنشأ جهة جديدة"
                          : "تتبع العقد والاستحقاق"}
                    </strong>
                  </div>
                </div>

                {preview.plannedStepsAr.length > 0 && (
                  <ul className="list-inside list-disc space-y-1 rounded-lg bg-white p-3 text-xs text-navy-800">
                    {preview.plannedStepsAr.map((step, i) => (
                      <li key={i}>{step}</li>
                    ))}
                  </ul>
                )}

                {preview.sameNameNoticesAr.length > 0 && (
                  <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-950">
                    <p className="font-bold">تنبيه تشابه أسماء (لن يتم أي دمج أو ربط بالاسم):</p>
                    <ul className="mt-1 list-inside list-disc space-y-0.5">
                      {preview.sameNameNoticesAr.map((n, i) => (
                        <li key={i}>{n}</li>
                      ))}
                    </ul>
                  </div>
                )}

                {preview.blockers.length > 0 && (
                  <div role="alert" className="rounded-lg border border-danger-200 bg-danger-50 p-3 text-xs text-danger-800">
                    <p className="font-bold">موانع تمنع اعتماد الخطة:</p>
                    <ul className="mt-1 list-inside list-disc space-y-0.5">
                      {preview.blockers.map((b, i) => (
                        <li key={i}>{b.message}</li>
                      ))}
                    </ul>
                  </div>
                )}

                {preview.readyToCommit && (
                  <label className="flex items-start gap-2 rounded-lg border border-emerald-300 bg-emerald-50 p-3 text-xs font-bold text-emerald-950">
                    <input
                      type="checkbox"
                      checked={confirmedPlan}
                      onChange={(e) => setConfirmedPlan(e.target.checked)}
                    />
                    <span>
                      أؤكد مراجعة خطة الإنشاء والربط أعلاه وتنفيذها ذريًا في معاملة واحدة بمعرّفات صريحة.
                    </span>
                  </label>
                )}
              </section>
            )}

            {error && (
              <p role="alert" className="rounded-xl bg-danger-50 p-3 text-xs font-bold text-danger-700">
                {error}
              </p>
            )}

            <div className="flex flex-wrap justify-end gap-2 border-t border-navy-100 pt-3">
              <button
                type="button"
                onClick={onClose}
                className="rounded-xl bg-navy-100 px-4 py-2 text-xs font-semibold text-navy-800"
              >
                إلغاء
              </button>
              <button
                type="button"
                data-testid="onboarding-preview-btn"
                disabled={busy}
                onClick={() => void runPreview()}
                className="rounded-xl border border-navy-800 bg-white px-4 py-2 text-xs font-bold text-navy-900 hover:bg-navy-50 disabled:opacity-50"
              >
                {busy && !preview ? "جارٍ المعاينة…" : "معاينة الخطة قبل التأكيد"}
              </button>
              {preview?.readyToCommit && (
                <button
                  type="button"
                  data-testid="onboarding-commit-btn"
                  disabled={busy || !confirmedPlan}
                  onClick={() => void runCommit()}
                  className="rounded-xl bg-accent-500 px-5 py-2 text-xs font-bold text-white hover:bg-accent-600 disabled:opacity-50"
                >
                  {busy ? "جارٍ التنفيذ الذري…" : "تأكيد وتنفيذ الخطة الموحّدة"}
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}
