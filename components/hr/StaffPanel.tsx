"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { Download, PowerOff, Printer, UserPlus } from "lucide-react";
import { StaffProfileModal } from "./StaffProfileModal";
import { StaffServiceLifecycleModal } from "./StaffServiceLifecycleModal";
import { UnifiedOnboardingModal } from "./UnifiedOnboardingModal";
import { CurrentPaySummary } from "./CurrentPaySummary";
import { useHrNavigation } from "./HrNavigation";
import { hrHref } from "@/lib/hr-navigation";
import { useHrReadEpoch } from "./useHrReadEpoch";
import { operationalStatus, operationalStatusLabel } from "@/lib/hr-operational-employment-shared";
import { Modal } from "@/components/Modal";
import { OwnerRecordActionMenu } from "@/components/owner/OwnerRecordActionMenu";
import { HistoryEditor, HrHistoryLauncher } from "./HistoryEditor";
import {
  HR_CONTRACT_KIND_LABEL, HR_DEPARTMENT_LABEL, HR_SALARY_PERIOD_LABEL, HR_WORK_STATUS_LABEL,
  type HrContractKind, type HrDepartment, type HrSalaryPeriod, type HrWorkStatus,
} from "@/lib/hr-shared";
import { CURRENCIES, CURRENCY_SHORT, parseAmount, toInputAmount, type Currency } from "@/lib/money";

/**
 * لوحة الطاقم — المدير وحده (الخادم يحرسها والشاشة تعكس ذلك).
 *
 * فيها شروط الأجر بعملتها ودوريتها وتاريخ سريانها، والربط الاختياري بحسابٍ
 * موجود، وسجل تغييرات كل ملف. القائمة نفسها تُظهر المسمًّى والحالة — والمبالغ
 * لا تخرج من هنا إلى أي دليل إسناد.
 */

type StaffView = import("@/lib/hr-shared").HrStaffView;

export interface StaffDetail {
  staff: StaffView;
  changes: { id: number; actor: string; actorRole: string | null; action: string; field: string | null; oldValue: string | null; newValue: string | null; reason: string | null; createdAt: string }[];
  linkedUser: { id: number; username: string; displayName: string; role: string; isActive: boolean } | null;
}

interface AdminUserOption { id: number; username: string; displayName: string; role: string; linked: boolean }

function isApprovedCurrency(value: string): value is Currency {
  return (CURRENCIES as string[]).includes(value);
}

function fmtDate(value: string | null): string {
  if (!value) return "—";
  return new Intl.DateTimeFormat("ar", { dateStyle: "medium" }).format(new Date(value));
}

const CONTRACT_ACTION_LABEL: Record<string, string> = {
  create: "إنشاء", update: "تعديل", pay_terms: "شروط الأجر", link_user: "ربط حساب", unlink_user: "فكّ حساب",
};

export function HrStaffPanel() {
  const navigation = useHrNavigation();
  const [localStaffId, setLocalStaffId] = useState<string>("");
  const profileId = navigation?.staffId ?? localStaffId;
  const readEpoch = useHrReadEpoch(), readSequence = useRef(0);
  const [staff, setStaff] = useState<StaffView[]>([]);
  const [search, setSearch] = useState("");
  const [departmentFilter, setDepartmentFilter] = useState<"" | HrDepartment>("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [editor, setEditor] = useState<{ mode: "create" } | { mode: "edit"; detail: StaffDetail } | null>(null);
  const [onboardingOpen, setOnboardingOpen] = useState(false);
  const [lifecycleTarget, setLifecycleTarget] = useState<{ id: number; fullName: string } | null>(null);
  // Refreshing the list must not detach an open history editor or its write lease.
  // The owner-scoped panel still detaches both on navigation/account changes.
  const [history, setHistory] = useState<{ id: number; label: string } | null>(null);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const params = new URLSearchParams(window.location.search);
    if (params.get("onboarding") === "1") {
      setOnboardingOpen(true);
    }
  }, []);

  const load = useCallback(async () => {
    const sequence = ++readSequence.current;
    setLoading(true); setStaff([]);
    try {
      const params = new URLSearchParams();
      if (search.trim()) params.set("q", search.trim());
      if (departmentFilter) params.set("department", departmentFilter);
      const response = await fetch(`/api/hr/staff?${params.toString()}`, { cache: "no-store" });
      if (!response.ok) {
        const payloadError = (await response.json().catch(() => null)) as { message?: string } | null;
        throw new Error(payloadError?.message ?? "تعذّر تحميل الطاقم.");
      }
      const rows = (await response.json()) as StaffView[];
      if (sequence !== readSequence.current) return;
      setStaff(rows);
      setError(null);
    } catch (loadError) {
      if (sequence !== readSequence.current) return;
      setError(loadError instanceof Error ? loadError.message : "تعذّر تحميل الطاقم.");
    } finally {
      if (sequence === readSequence.current) setLoading(false);
    }
  }, [search, departmentFilter]);

  const invalidateRead = useCallback(() => { readSequence.current++; }, []);
  useLayoutEffect(() => { invalidateRead(); setStaff([]); setLoading(true); return invalidateRead; }, [load, invalidateRead]);
  useEffect(() => { void load(); return invalidateRead; }, [load, readEpoch, invalidateRead]);


  const [statusFilter, setStatusFilter] = useState<string>("all");

  const filteredStaff = useMemo(() => {
    if (statusFilter === "all") return staff;
    return staff.filter((m) => operationalStatus(m) === statusFilter);
  }, [staff, statusFilter]);

  const kpis = useMemo(() => {
    const active = staff.filter((m) => operationalStatus(m) === "active").length;
    const linked = staff.filter((m) => m.userId !== null).length;
    const needsPayReview = staff.filter((m) => !m.currentPay?.terms || (m.currentPay?.blockers?.length ?? 0) > 0).length;
    return { total: staff.length, active, linked, needsPayReview };
  }, [staff]);

  const exportStaffCsv = () => {
    const headers = ["الرقم", "الاسم الكامل", "المسمى الوظيفي", "القسم", "حالة العمل", "تاريخ الالتحاق", "نوع التعاقد", "الحساب"];
    const rows = filteredStaff.map((m) => [
      m.id,
      m.fullName,
      m.jobTitle || "",
      HR_DEPARTMENT_LABEL[m.department],
      operationalStatusLabel(m),
      m.hireDate ?? "",
      m.currentPay?.terms ? HR_CONTRACT_KIND_LABEL[m.currentPay.terms.kind] : "يحتاج مراجعة",
      m.userId !== null ? "مرتبط" : "بلا حساب",
    ]);
    const esc = (v: string | number) => (/[",\n\r]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
    const csv = "\uFEFF" + [headers.map(esc).join(","), ...rows.map((r) => r.map(esc).join(","))].join("\r\n");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "hr-staff-directory.csv";
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  return (
    <section aria-label="ملفات الطاقم" className="space-y-4">
      {/* Workforce KPI Strip */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <button
          type="button"
          onClick={() => setStatusFilter("all")}
          className="rounded-xl border border-navy-100 bg-white p-3.5 text-right transition-colors hover:border-navy-300"
        >
          <span className="block text-xs text-navy-500">إجمالي ملفات الطاقم</span>
          <span className="mt-1 block font-mono text-2xl font-extrabold tabular-nums text-navy-900">
            {loading ? "—" : kpis.total}
          </span>
        </button>
        <button
          type="button"
          onClick={() => setStatusFilter("active")}
          className="rounded-xl border border-navy-100 bg-white p-3.5 text-right transition-colors hover:border-emerald-300"
        >
          <span className="block text-xs text-navy-500">نشط على رأس العمل</span>
          <span className="mt-1 block font-mono text-2xl font-extrabold tabular-nums text-emerald-700">
            {loading ? "—" : kpis.active}
          </span>
        </button>
        <div className="rounded-xl border border-navy-100 bg-white p-3.5 text-right">
          <span className="block text-xs text-navy-500">مرتبط بحساب دخول</span>
          <span className="mt-1 block font-mono text-2xl font-extrabold tabular-nums text-navy-900">
            {loading ? "—" : kpis.linked}
          </span>
        </div>
        <div className="rounded-xl border border-navy-100 bg-white p-3.5 text-right">
          <span className="block text-xs text-navy-500">شروط أجر تحتاج مراجعة</span>
          <span className={`mt-1 block font-mono text-2xl font-extrabold tabular-nums ${kpis.needsPayReview > 0 ? "text-amber-700" : "text-navy-900"}`}>
            {loading ? "—" : kpis.needsPayReview}
          </span>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2 rounded-xl border border-navy-100 bg-white p-3">
        <input
          type="search" value={search} onChange={(event) => setSearch(event.target.value)}
          placeholder="ابحث بالاسم أو المسمّى…" aria-label="بحث في الطاقم"
          className="min-w-0 flex-1 rounded-xl border border-navy-200 bg-white px-3 py-2 text-sm"
        />
        <select value={departmentFilter} onChange={(event) => setDepartmentFilter(event.target.value as "" | HrDepartment)}
          aria-label="القسم" className="rounded-xl border border-navy-200 bg-white px-3 py-2 text-sm">
          <option value="">كل الأقسام</option>
          {(Object.keys(HR_DEPARTMENT_LABEL) as HrDepartment[]).map((department) => (
            <option key={department} value={department}>{HR_DEPARTMENT_LABEL[department]}</option>
          ))}
        </select>
        <select
          value={statusFilter}
          onChange={(event) => setStatusFilter(event.target.value)}
          aria-label="تصفية حسب الوضع الوظيفي"
          className="rounded-xl border border-navy-200 bg-white px-3 py-2 text-sm"
        >
          <option value="all">كل حالات العمل</option>
          <option value="active">نشط</option>
          <option value="suspended">موقوف</option>
          <option value="ended">منتهي</option>
        </select>
        <button
          type="button"
          onClick={exportStaffCsv}
          disabled={filteredStaff.length === 0}
          className="inline-flex items-center gap-1.5 rounded-xl border border-navy-200 bg-white px-3 py-2 text-xs font-bold text-navy-700 hover:bg-navy-50 disabled:opacity-40 whitespace-nowrap shrink-0"
        >
          <Download className="h-3.5 w-3.5" />
          تصدير CSV
        </button>
        <Link
          href="/print/hr/staff"
          className="inline-flex items-center gap-1.5 rounded-xl border border-navy-200 bg-white px-3 py-2 text-xs font-bold text-navy-700 hover:bg-navy-50 whitespace-nowrap shrink-0"
        >
          <Printer className="h-3.5 w-3.5" />
          طباعة السجل
        </Link>
        <button
          type="button"
          data-testid="open-unified-onboarding"
          onClick={() => setOnboardingOpen(true)}
          className="inline-flex items-center gap-1.5 rounded-xl bg-navy-900 px-4 py-2 text-sm font-bold text-white hover:bg-navy-800 whitespace-nowrap shrink-0"
        >
          <UserPlus className="h-4 w-4" />
          إضافة موظف / طبيب
        </button>
        <button onClick={() => setEditor({ mode: "create" })}
          className="inline-flex items-center gap-1.5 rounded-xl bg-accent-500 px-4 py-2 text-sm font-bold text-white hover:bg-accent-600 whitespace-nowrap shrink-0">
          <UserPlus className="h-4 w-4" />
          ملف موظف جديد
        </button>
      </div>

      {error && <p role="alert" className="rounded-xl bg-danger-50 p-3 text-sm text-danger-700">{error}</p>}

      {loading ? (
        <p className="rounded-xl border border-navy-100 bg-white p-6 text-center text-sm text-navy-500">جارٍ التحميل…</p>
      ) : filteredStaff.length === 0 ? (
        <p className="rounded-xl border border-navy-100 bg-white p-6 text-center text-sm text-navy-500">لا ملفات طاقم مطابقة للعرض الحالي.</p>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-navy-100 bg-white">
          <table className="w-full min-w-160 text-right text-sm">
            <thead>
              <tr className="border-b border-navy-100 bg-navy-50/50 text-xs text-navy-600">
                <th className="p-3 font-semibold">الاسم</th>
                <th className="p-3 font-semibold">المسمّى الوظيفي</th>
                <th className="p-3 font-semibold">القسم</th>
                <th className="p-3 font-semibold">حالة العمل</th>
                <th className="p-3 font-semibold">الالتحاق</th>
                <th className="p-3 font-semibold">نوع التعاقد</th>
                <th className="p-3 font-semibold">شروط الأجر</th>
                <th className="p-3 font-semibold">الحساب</th>
                <th className="p-3 font-semibold">الخدمة</th>
              </tr>
            </thead>
            <tbody>
              {filteredStaff.map((member) => (
                <tr key={member.id} className="border-b border-navy-50 last:border-0 hover:bg-navy-50/50">
                  <td className="p-3">
                    <Link prefetch={false} scroll={false} href={navigation?.href({ staffId: String(member.id), profileTab: "overview", contractId: null }) ?? hrHref("", { tab: "staff", staffId: String(member.id) })} className="font-semibold text-brand-blue hover:underline">
                      {member.fullName}
                    </Link>
                    <div className="mt-2"><HrHistoryLauncher staffId={member.id} label={member.fullName} kind="employment" onOpen={() => setHistory({ id: member.id, label: member.fullName })} /></div>
                  </td>
                  <td className="p-3">{member.jobTitle || "—"}</td>
                  <td className="p-3">{HR_DEPARTMENT_LABEL[member.department]}</td>
                  <td className="p-3">
                    <span className={`text-xs font-semibold ${
                      operationalStatus(member) === "active" ? "text-success-700"
                        : operationalStatus(member) === "suspended" ? "text-warning-900"
                        : "text-navy-600"}`}>
                      {operationalStatusLabel(member)}
                    </span>
                  </td>
                  <td className="p-3 text-xs tabular-nums">{fmtDate(member.hireDate)}</td>
                  <td className="p-3 text-xs">{member.currentPay?.terms ? HR_CONTRACT_KIND_LABEL[member.currentPay.terms.kind] : "نوع التعاقد يحتاج مراجعة"}</td>
                  <td className="p-3 text-xs tabular-nums">
                    <CurrentPaySummary pay={member.currentPay} staffId={member.id} compact />
                  </td>
                  <td className="p-3 text-xs text-navy-600">{member.userId !== null ? "مرتبط" : "بلا حساب"}</td>
                  <td className="p-3 text-xs">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        data-testid={`staff-lifecycle-btn-${member.id}`}
                        onClick={() => setLifecycleTarget({ id: member.id, fullName: member.fullName })}
                        className="inline-flex items-center gap-1 rounded-lg border border-navy-200 bg-white px-2.5 py-1 text-xs font-semibold text-navy-800 hover:bg-navy-50"
                      >
                        <PowerOff className="h-3 w-3" />
                        إنهاء / تفعيل الخدمة
                      </button>
                      <OwnerRecordActionMenu
                        entityKind="hr_staff"
                        entityId={member.id}
                        entityLabel={member.fullName}
                        onCompleted={() => void load()}
                        onTriggerAlternative={() => setLifecycleTarget({ id: member.id, fullName: member.fullName })}
                      />
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {history && <HistoryEditor key={history.id} staffId={history.id} kind="employment" label={history.label} onClose={() => setHistory(null)} />}
      {profileId && !editor && <StaffProfileModal staffId={profileId} open onClose={() => navigation ? navigation.closeProfile() : setLocalStaffId("")} onEdit={detail => setEditor({ mode: "edit", detail })} />}

      {editor?.mode === "create" && (
        <StaffEditorModal onClose={() => setEditor(null)} onSaved={() => { setEditor(null); void load(); }} />
      )}
      {editor?.mode === "edit" && (
        <StaffEditorModal detail={editor.detail} onClose={() => setEditor(null)} onSaved={() => { setEditor(null); void load(); }} />
      )}
      {onboardingOpen && (
        <UnifiedOnboardingModal
          onClose={() => setOnboardingOpen(false)}
          onCompleted={() => {
            void load();
          }}
        />
      )}
      {lifecycleTarget && (
        <StaffServiceLifecycleModal
          staffId={lifecycleTarget.id}
          fullName={lifecycleTarget.fullName}
          onClose={() => setLifecycleTarget(null)}
          onSaved={() => {
            setLifecycleTarget(null);
            void load();
          }}
        />
      )}
    </section>
  );
}

/** محرر ملف الموظف — إنشاء وتعديل في نموذجٍ واحد. */
function StaffEditorModal({ detail, onClose, onSaved }: {
  detail?: StaffDetail;
  onClose: () => void;
  onSaved: () => void;
}) {
  const existing = detail?.staff;
  const payEpoch = useHrReadEpoch();
  const [currentPay, setCurrentPay] = useState(existing?.currentPay);
  const [payReadPending, setPayReadPending] = useState(false);
  const payLocked = Boolean(existing && (payReadPending || !currentPay || currentPay.profilePayLocked));
  useEffect(() => {
    if (!existing) return;
    const abort = new AbortController();
    setPayReadPending(true);
    void (async () => {
      try {
        const response = await fetch(`/api/hr/staff/${existing.id}`, { cache: 'no-store', signal: abort.signal });
        if (!response.ok) throw new Error('pay read failed');
        const fresh = await response.json() as StaffDetail;
        if (fresh.staff.id !== existing.id) throw new Error('pay identity mismatch');
        if (!abort.signal.aborted) setCurrentPay(fresh.staff.currentPay);
      } catch { if (!abort.signal.aborted) setCurrentPay(undefined); }
      finally { if (!abort.signal.aborted) setPayReadPending(false); }
    })();
    return () => abort.abort();
  }, [existing, payEpoch]);
  const [fullName, setFullName] = useState(existing?.fullName ?? "");
  const [jobTitle, setJobTitle] = useState(existing?.jobTitle ?? "");
  const [department, setDepartment] = useState<HrDepartment>(existing?.department ?? "other");
  const [workStatus, setWorkStatus] = useState<HrWorkStatus>(existing?.workStatus ?? "active");
  const [hireDate, setHireDate] = useState(existing?.hireDate ?? "");
  const [endDate, setEndDate] = useState(existing?.endDate ?? "");
  const [contractKind, setContractKind] = useState<HrContractKind>(existing?.contractKind ?? "commission");
  const requiresSalary = contractKind === "salary" || contractKind === "salary_commission";
  // الإدخال بوحدات المبلغ البشرية (1,500,000 ريال) لا وحداتٍ صغرى — التحويل بأدوات
  // المال المعتمدة حسب العملة (اليمني وحدة، والسعودي والدولار هللة/سنت).
  const [amount, setAmount] = useState(existing?.payTerms ? toInputAmount(existing.payTerms.amountMinor, (isApprovedCurrency(existing.payTerms.currency) ? existing.payTerms.currency : "YER")) : "");
  const [currency, setCurrency] = useState<Currency>(isApprovedCurrency(existing?.payTerms?.currency ?? "") ? (existing!.payTerms!.currency as Currency) : "YER");
  const [period, setPeriod] = useState<HrSalaryPeriod>(existing?.payTerms?.period ?? "monthly");
  const [effectiveOn, setEffectiveOn] = useState(existing?.payTerms?.effectiveOn ?? "");
  const [phone, setPhone] = useState(existing?.phone ?? "");
  const [note, setNote] = useState(existing?.note ?? "");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [linkMode, setLinkMode] = useState(false);
  const [userOptions, setUserOptions] = useState<AdminUserOption[]>([]);
  const [linkUserId, setLinkUserId] = useState("");
  const [linkReason, setLinkReason] = useState("");

  useEffect(() => {
    if (!linkMode) return;
    void (async () => {
      const response = await fetch("/api/users", { cache: "no-store" });
      if (!response.ok) { setError("تعذّر تحميل حسابات المستخدمين."); return; }
      const users = (await response.json()) as { id: number; username: string; display_name: string; role: string }[];
      setUserOptions(users.map((user) => ({
        id: Number(user.id), username: user.username, displayName: user.display_name, role: user.role,
        linked: false,
      })));
    })();
  }, [linkMode]);

  const buildBody = (): Record<string, unknown> | { error: string } => {
    if (existing && (payReadPending || !currentPay)) return { error: "انتظر اكتمال التحقق من مصدر الأجر قبل حفظ الملف؛ لم تُرسل تغييرات." };
    const body: Record<string, unknown> = {
      fullName: fullName.trim(), jobTitle: jobTitle.trim(), department,
      hireDate: hireDate || null,
      endDate: endDate || null,
      ...(payLocked || (existing && contractKind === "unspecified") ? {} : { contractKind }),
      phone: phone.trim() || null, note: note.trim() || null,
    };
    // حالة العمل تُرسل دائمًا: ما اختاره المستخدم هو ما يُحفظ (وفي الإنشاء والتعديل).
    body.workStatus = workStatus;
    if (payLocked) {
      // Metadata edits must not resubmit the obsolete secondary wage snapshot.
    } else if (requiresSalary) {
      // راتب/راتب ونسبة: الشروط الأربعة إلزامية — بالوحدات البشرية هنا وتتحول
      // إلى وحداتٍ صغرى بأدوات المال حسب العملة (لا قسمة ثابتة).
      const parsedAmount = parseAmount(amount.trim(), currency);
      if (parsedAmount === null || parsedAmount <= 0) {
        return { error: `اكتب مبلغ الراتب بعملة ${CURRENCY_SHORT[currency]} — الرقم الذي تكتبه هو المبلغ الظاهر لا وحداتٍ صغرى.` };
      }
      if (!effectiveOn) {
        return { error: "اختر تاريخ سريان الراتب." };
      }
      body.salaryAmountMinor = parsedAmount;
      body.salaryCurrency = currency;
      body.salaryPeriod = period;
      body.salaryEffectiveOn = effectiveOn;
    }
    if (existing) {
      body.reason = reason.trim() || undefined;
      // حماية من الحفظ فوق نسخةٍ أحدث: الطابع كما رأيناه عند فتح الملف.
      body.expectedUpdatedAt = existing.updatedAt;
    }
    return body;
  };

  const submit = async () => {
    const built = buildBody();
    if ("error" in built && typeof built.error === "string") {
      setError(built.error);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(existing ? `/api/hr/staff/${existing.id}` : "/api/hr/staff", {
        method: existing ? "PATCH" : "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(built),
      });
      if (!response.ok) {
        const payloadError = (await response.json().catch(() => null)) as { message?: string } | null;
        throw new Error(payloadError?.message ?? "تعذّر الحفظ.");
      }
      onSaved();
    } catch (submitError) {
      setError(submitError instanceof Error ? submitError.message : "تعذّر الحفظ.");
    } finally {
      setBusy(false);
    }
  };

  const submitLink = async (action: "link_user" | "unlink_user") => {
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(`/api/hr/staff/${existing?.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action, userId: Number(linkUserId), reason: linkReason.trim() }),
      });
      if (!response.ok) {
        const payloadError = (await response.json().catch(() => null)) as { message?: string } | null;
        throw new Error(payloadError?.message ?? "تعذّر تنفيذ الربط.");
      }
      onSaved();
    } catch (linkError) {
      setError(linkError instanceof Error ? linkError.message : "تعذّر تنفيذ الربط.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal onClose={onClose} label={existing ? `ملف ${existing.fullName}` : "ملف موظف جديد"} alignTop>
      <div className="mx-auto w-full max-w-2xl rounded-2xl bg-white p-5 shadow-raised">
        <h2 className="mb-4 text-lg font-bold text-navy-900">
          {existing ? `ملف: ${existing.fullName}` : "ملف موظف جديد"}
        </h2>

        <div className="grid gap-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="grid gap-1 text-sm font-semibold text-navy-800">
              الاسم الكامل
              <input value={fullName} onChange={(event) => setFullName(event.target.value)} maxLength={120}
                className="rounded-xl border border-navy-200 px-3 py-2 text-sm font-normal" />
            </label>
            <label className="grid gap-1 text-sm font-semibold text-navy-800">
              المسمّى الوظيفي — حرّ، لا يمنح أي صلاحية
              <input value={jobTitle} onChange={(event) => setJobTitle(event.target.value)} maxLength={80}
                placeholder="مثل: حارس، منسق مرضى، سكرتيرة…"
                className="rounded-xl border border-navy-200 px-3 py-2 text-sm font-normal" />
            </label>
            <label className="grid gap-1 text-sm font-semibold text-navy-800">
              القسم
              <select value={department} onChange={(event) => setDepartment(event.target.value as HrDepartment)}
                className="rounded-xl border border-navy-200 px-3 py-2 text-sm font-normal">
                {(Object.keys(HR_DEPARTMENT_LABEL) as HrDepartment[]).map((dep) => (
                  <option key={dep} value={dep}>{HR_DEPARTMENT_LABEL[dep]}</option>
                ))}
              </select>
            </label>
            <label className="grid gap-1 text-sm font-semibold text-navy-800">
              {existing?.operationalEmployment?.revision ? "ملاحظة الحالة القديمة — التغيير من تاريخ العمل" : "حالة العمل"}
              <select disabled={Boolean(existing?.operationalEmployment?.revision)} value={workStatus} onChange={(event) => setWorkStatus(event.target.value as HrWorkStatus)}
                className="rounded-xl border border-navy-200 px-3 py-2 text-sm font-normal">
                {(Object.keys(HR_WORK_STATUS_LABEL) as HrWorkStatus[]).map((status) => (
                  <option key={status} value={status}>{HR_WORK_STATUS_LABEL[status]}</option>
                ))}
              </select>
            </label>
            <label className="grid gap-1 text-sm font-semibold text-navy-800">
              تاريخ الالتحاق
              <input disabled={Boolean(existing?.operationalEmployment?.revision)} type="date" value={hireDate} onChange={(event) => setHireDate(event.target.value)}
                className="rounded-xl border border-navy-200 px-3 py-2 text-sm font-normal ltr-nums" />
            </label>
            <label className="grid gap-1 text-sm font-semibold text-navy-800">
              تاريخ الانتهاء
              <input disabled={Boolean(existing?.operationalEmployment?.revision)} type="date" value={endDate} onChange={(event) => setEndDate(event.target.value)}
                className="rounded-xl border border-navy-200 px-3 py-2 text-sm font-normal ltr-nums" />
            </label>
          </div>

          {existing && <CurrentPaySummary pay={currentPay} staffId={existing.id} />}
          {payLocked && <p className="rounded-xl bg-info-50 p-3 text-sm text-info-900">{currentPay?.profilePayLocked ? "شروط أجر الملف مقفلة لوجود عقد حاكم. لتغيير الأجر افتح «مراجعة العقد وإضافة ملحق» أعلاه؛ باقي بيانات الملف قابلة للتحرير." : "شروط الأجر مقفلة حتى يكتمل التحقق من مصدرها الحالي."}</p>}
          <fieldset disabled={payLocked} className="rounded-xl border border-navy-100 p-3 disabled:opacity-60">
            <legend className="px-1 text-sm font-bold text-navy-900">نوع التعاقد وشروط الأجر</legend>
            <div className="grid gap-3">
              <div className="flex flex-wrap gap-3 text-sm">
                {(Object.keys(HR_CONTRACT_KIND_LABEL) as HrContractKind[])
                  .filter((kind) => kind !== "unspecified" || !existing || existing.contractKind === "unspecified")
                  .map((kind) => (
                  <label key={kind} className="flex items-center gap-1.5 font-semibold text-navy-800">
                    <input type="radio" name="contractKind" checked={contractKind === kind}
                      onChange={() => setContractKind(kind)} />
                    {HR_CONTRACT_KIND_LABEL[kind]}
                  </label>
                ))}
              </div>
              <p className="rounded-lg bg-info-50 p-2 text-xs text-info-900">
                تعاقد «النسبة» يُقرأ من ملف الطبيب في الجهات الحالي ولا يُعدَّل من هنا — إضافة ملفٍ لا تغيّر نسبته،
                والتحويل إلى «نسبة» يمسح شروط الراتب المحفوظة في نفس الحفظ. شروط التعاقد غير الموثّقة لا تسجّل راتبًا، والراتب الموثّق يُحفظ بعملته ودوريته وتاريخ سريانه.
              </p>
              {requiresSalary && (
                <div className="grid gap-3 sm:grid-cols-4">
                  <label className="grid gap-1 text-sm font-semibold text-navy-800 sm:col-span-1">
                    المبلغ ({CURRENCY_SHORT[currency]})
                    <input type="text" inputMode="decimal" value={amount} onChange={(event) => setAmount(event.target.value)}
                      placeholder={currency === "YER" ? "مثل: 1500000" : "مثل: 1500.00"}
                      className="rounded-xl border border-navy-200 px-3 py-2 text-sm font-normal ltr-nums" />
                  </label>
                  <label className="grid gap-1 text-sm font-semibold text-navy-800">
                    العملة
                    <select value={currency} onChange={(event) => setCurrency(event.target.value as Currency)}
                      className="rounded-xl border border-navy-200 px-3 py-2 text-sm font-normal">
                      {CURRENCIES.map((value) => (
                        <option key={value} value={value}>{value} — {CURRENCY_SHORT[value]}</option>
                      ))}
                    </select>
                  </label>
                  <label className="grid gap-1 text-sm font-semibold text-navy-800">
                    الدورية
                    <select value={period} onChange={(event) => setPeriod(event.target.value as HrSalaryPeriod)}
                      className="rounded-xl border border-navy-200 px-3 py-2 text-sm font-normal">
                      {(Object.keys(HR_SALARY_PERIOD_LABEL) as HrSalaryPeriod[]).map((value) => (
                        <option key={value} value={value}>{HR_SALARY_PERIOD_LABEL[value]}</option>
                      ))}
                    </select>
                  </label>
                  <label className="grid gap-1 text-sm font-semibold text-navy-800">
                    سريان المبلغ
                    <input type="date" value={effectiveOn} onChange={(event) => setEffectiveOn(event.target.value)}
                      className="rounded-xl border border-navy-200 px-3 py-2 text-sm font-normal ltr-nums" />
                  </label>
                </div>
              )}
            </div>
          </fieldset>

          <div className="grid gap-3 sm:grid-cols-2">
            <label className="grid gap-1 text-sm font-semibold text-navy-800">
              الهاتف
              <input value={phone} onChange={(event) => setPhone(event.target.value)} maxLength={40}
                className="rounded-xl border border-navy-200 px-3 py-2 text-sm font-normal ltr-nums" />
            </label>
            {existing && (
              <label className="grid gap-1 text-sm font-semibold text-navy-800">
                سبب هذا التعديل (يُسجَّل)
                <input value={reason} onChange={(event) => setReason(event.target.value)} maxLength={300}
                  className="rounded-xl border border-navy-200 px-3 py-2 text-sm font-normal" />
              </label>
            )}
          </div>
          <label className="grid gap-1 text-sm font-semibold text-navy-800">
            ملاحظة
            <textarea value={note} onChange={(event) => setNote(event.target.value)} rows={2} maxLength={2000}
              className="rounded-xl border border-navy-200 px-3 py-2 text-sm font-normal" />
          </label>

          {existing && (
            <section aria-label="حساب الدخول" className="rounded-xl border border-navy-100 p-3 text-sm">
              <h3 className="mb-2 font-bold text-navy-900">حساب الدخول — اختياري وفريد</h3>
              {detail?.linkedUser ? (
                <div className="grid gap-2">
                  <p className="text-navy-700">
                    مرتبط بالحساب «{detail.linkedUser.username}» ({detail.linkedUser.displayName}) — دور الدخول: {detail.linkedUser.role}.
                    {detail.linkedUser.isActive ? "" : " الحساب معطّل حاليًا."}
                  </p>
                  <p className="text-xs text-navy-500">
                    الملف ليس حسابًا: صلاحيات الدخول تُدار من شاشة المستخدمين وحدها، ولا يُنشأ حسابٌ من هنا.
                  </p>
                  {!linkMode && (
                    <button onClick={() => setLinkMode(true)} className="justify-self-start rounded-xl bg-navy-100 px-4 py-1.5 text-xs font-semibold text-navy-800">
                      فكّ الربط…
                    </button>
                  )}
                  {linkMode && (
                    <div className="grid gap-2">
                      <input value={linkReason} onChange={(event) => setLinkReason(event.target.value)} maxLength={300}
                        placeholder="سبب الفكّ (إلزامي — يُسجَّل)"
                        className="rounded-xl border border-navy-200 px-3 py-2 text-sm" />
                      <div className="flex gap-2">
                        <button disabled={busy || !linkReason.trim()} onClick={() => void submitLink("unlink_user")}
                          className="rounded-xl bg-danger-700 px-4 py-1.5 text-xs font-bold text-white disabled:opacity-50">تأكيد الفكّ</button>
                        <button onClick={() => setLinkMode(false)} className="rounded-xl bg-white px-4 py-1.5 text-xs font-semibold text-navy-800">تراجع</button>
                      </div>
                    </div>
                  )}
                </div>
              ) : (
                <div className="grid gap-2">
                  <p className="text-navy-700">بلا حساب دخول — يصلح لمن لا يدخل البرنامج (حارس، منسق…).</p>
                  {!linkMode && (
                    <button onClick={() => setLinkMode(true)} className="justify-self-start rounded-xl bg-navy-100 px-4 py-1.5 text-xs font-semibold text-navy-800">
                      ربط بحسابٍ موجود…
                    </button>
                  )}
                  {linkMode && (
                    <div className="grid gap-2">
                      <select value={linkUserId} onChange={(event) => setLinkUserId(event.target.value)}
                        className="rounded-xl border border-navy-200 px-3 py-2 text-sm">
                        <option value="">اختر الحساب الموجود…</option>
                        {userOptions.map((user) => (
                          <option key={user.id} value={user.id}>{user.username} — {user.displayName} ({user.role})</option>
                        ))}
                      </select>
                      <input value={linkReason} onChange={(event) => setLinkReason(event.target.value)} maxLength={300}
                        placeholder="سبب الربط (إلزامي — يُسجَّل)"
                        className="rounded-xl border border-navy-200 px-3 py-2 text-sm" />
                      <div className="flex gap-2">
                        <button disabled={busy || !linkUserId || !linkReason.trim()} onClick={() => void submitLink("link_user")}
                          className="rounded-xl bg-navy-800 px-4 py-1.5 text-xs font-bold text-white disabled:opacity-50">ربط</button>
                        <button onClick={() => setLinkMode(false)} className="rounded-xl bg-white px-4 py-1.5 text-xs font-semibold text-navy-800">تراجع</button>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </section>
          )}

          {existing && detail && detail.changes.length > 0 && (
            <section aria-label="سجل تغييرات الملف" className="grid gap-1">
              <h3 className="text-sm font-bold text-navy-900">سجل التغييرات</h3>
              <ul className="grid max-h-40 gap-1 overflow-y-auto text-xs">
                {detail.changes.map((change) => (
                  <li key={change.id} className="rounded-lg bg-navy-50 px-3 py-1.5 text-navy-800">
                    <span className="font-semibold">{change.actor}</span>
                    {" "}— {CONTRACT_ACTION_LABEL[change.action] ?? change.action}
                    {change.field ? ` (${change.field})` : ""}
                    {change.oldValue !== null ? `: ${change.oldValue} ← ` : ": "}
                    {change.newValue}
                    {change.reason ? ` — السبب: ${change.reason}` : ""}
                    <span className="ms-2 text-navy-500">{fmtDate(change.createdAt)}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {error && <p role="alert" className="rounded-xl bg-danger-50 p-3 text-sm text-danger-700">{error}</p>}

          <div className="flex justify-end gap-2">
            <button onClick={onClose} className="rounded-xl bg-navy-100 px-4 py-2 text-sm font-semibold text-navy-800">إلغاء</button>
            <button onClick={() => void submit()} disabled={busy || fullName.trim().length < 2}
              className="rounded-xl bg-accent-500 px-4 py-2 text-sm font-bold text-white disabled:opacity-50">
              {busy ? "جارٍ الحفظ…" : "حفظ"}
            </button>
          </div>
        </div>
      </div>
    </Modal>
  );
}
