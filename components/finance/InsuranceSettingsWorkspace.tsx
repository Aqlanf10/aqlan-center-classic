"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import { OwnerRecordActionMenu } from "@/components/owner/OwnerRecordActionMenu";
import {
  ArrowRight,
  Building2,
  CheckCircle2,
  Landmark,
  Pencil,
  Percent,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  X,
} from "lucide-react";
import {
  ACCOUNT_BY_CODE,
  AR_ACCOUNT,
  INSURANCE_ASSET_ACCOUNT_CODES,
  INSURANCE_RECEIVABLE_ACCOUNT_CODES,
} from "@/lib/accounting";
import {
  CURRENCIES,
  CURRENCY_LABEL,
  formatMoney,
  parseAmount,
  toInputAmount,
  type Currency,
} from "@/lib/money";
import type { InsuranceCompany } from "@/lib/insurance";

interface Props {
  isAdmin: boolean;
}

interface CompanyFormState {
  id: number | null;
  name: string;
  code: string;
  contactPerson: string;
  phone: string;
  email: string;
  defaultCurrency: Currency;
  defaultCoveragePercent: string;
  maxCoverageInput: string;
  receivableAccountCode: string;
  settlementAssetAccountCode: string;
  isActive: boolean;
  note: string;
}

const DEFAULT_FORM: CompanyFormState = {
  id: null,
  name: "",
  code: "",
  contactPerson: "",
  phone: "",
  email: "",
  defaultCurrency: "YER",
  defaultCoveragePercent: "80",
  maxCoverageInput: "",
  receivableAccountCode: "1202",
  settlementAssetAccountCode: "1111",
  isActive: true,
  note: "",
};

const QUICK_COVERAGE_PRESETS = [50, 70, 80, 90, 100];

function accountLabel(code: string): string {
  const account = ACCOUNT_BY_CODE.get(code);
  return account ? `${account.code} — ${account.name}` : code;
}

function formFromCompany(company: InsuranceCompany): CompanyFormState {
  return {
    id: company.id,
    name: company.name,
    code: company.code ?? "",
    contactPerson: company.contactPerson ?? "",
    phone: company.phone ?? "",
    email: company.email ?? "",
    defaultCurrency: company.defaultCurrency,
    defaultCoveragePercent: String(company.defaultCoveragePercent),
    maxCoverageInput:
      company.maxCoverageMinor !== null
        ? toInputAmount(company.maxCoverageMinor, company.defaultCurrency)
        : "",
    receivableAccountCode: company.receivableAccountCode,
    settlementAssetAccountCode: company.settlementAssetAccountCode,
    isActive: company.isActive,
    note: company.note ?? "",
  };
}

export function InsuranceSettingsWorkspace({ isAdmin }: Props) {
  const [companies, setCompanies] = useState<InsuranceCompany[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<"all" | "active" | "inactive">("all");
  const [notice, setNotice] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const [modalOpen, setModalOpen] = useState(false);
  const [form, setForm] = useState<CompanyFormState>(DEFAULT_FORM);
  const [saving, setSaving] = useState(false);
  const [togglingId, setTogglingId] = useState<number | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/insurance/companies", { cache: "no-store" });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setNotice({ tone: "error", text: data.message ?? "تعذّر تحميل إعدادات شركات التأمين." });
        return;
      }
      const data: { companies: InsuranceCompany[] } = await res.json();
      setCompanies(data.companies ?? []);
    } catch {
      setNotice({ tone: "error", text: "تعذّر الاتصال بالخادم أثناء تحميل شركات التأمين." });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return companies.filter((c) => {
      if (statusFilter === "active" && !c.isActive) return false;
      if (statusFilter === "inactive" && c.isActive) return false;
      if (!q) return true;
      return (
        c.name.toLowerCase().includes(q) ||
        (c.code ?? "").toLowerCase().includes(q) ||
        (c.contactPerson ?? "").toLowerCase().includes(q) ||
        c.receivableAccountCode.includes(q) ||
        c.settlementAssetAccountCode.includes(q)
      );
    });
  }, [companies, search, statusFilter]);

  const metrics = useMemo(() => {
    const total = companies.length;
    const active = companies.filter((c) => c.isActive);
    const avgCoverage =
      active.length > 0
        ? Math.round(active.reduce((sum, c) => sum + c.defaultCoveragePercent, 0) / active.length)
        : 0;
    const distinctReceivableAccounts = new Set(companies.map((c) => c.receivableAccountCode)).size;
    return {
      total,
      activeCount: active.length,
      avgCoverage,
      distinctReceivableAccounts,
    };
  }, [companies]);

  function openCreateModal() {
    setForm(DEFAULT_FORM);
    setNotice(null);
    setModalOpen(true);
  }

  function openEditModal(company: InsuranceCompany) {
    setForm(formFromCompany(company));
    setNotice(null);
    setModalOpen(true);
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (!isAdmin || saving) return;

    const trimmedName = form.name.trim();
    if (trimmedName.length < 2) {
      setNotice({ tone: "error", text: "أدخل اسم شركة التأمين بشكل صحيح." });
      return;
    }

    const parsedPercent = Number(form.defaultCoveragePercent);
    if (!Number.isInteger(parsedPercent) || parsedPercent < 0 || parsedPercent > 100) {
      setNotice({ tone: "error", text: "نسبة التغطية يجب أن تكون عددًا صحيحًا بين 0% و 100%." });
      return;
    }

    let maxCoverageMinor: number | null = null;
    if (form.maxCoverageInput.trim()) {
      const parsedCap = parseAmount(form.maxCoverageInput, form.defaultCurrency);
      if (parsedCap === null || parsedCap < 0) {
        setNotice({ tone: "error", text: "سقف التغطية للفاتورة غير صالح." });
        return;
      }
      maxCoverageMinor = parsedCap;
    }

    setSaving(true);
    setNotice(null);
    try {
      const endpoint =
        form.id !== null ? `/api/insurance/companies/${form.id}` : "/api/insurance/companies";
      const method = form.id !== null ? "PATCH" : "POST";
      const payload = {
        name: trimmedName,
        code: form.code.trim() || null,
        contactPerson: form.contactPerson.trim() || null,
        phone: form.phone.trim() || null,
        email: form.email.trim() || null,
        defaultCurrency: form.defaultCurrency,
        defaultCoveragePercent: parsedPercent,
        maxCoverageMinor,
        receivableAccountCode: form.receivableAccountCode,
        settlementAssetAccountCode: form.settlementAssetAccountCode,
        isActive: form.isActive,
        note: form.note.trim() || null,
      };

      const res = await fetch(endpoint, {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setNotice({ tone: "error", text: data.message ?? "تعذّر حفظ إعدادات شركة التأمين." });
        return;
      }
      setModalOpen(false);
      setNotice({
        tone: "ok",
        text:
          form.id !== null
            ? `تم تحديث إعدادات شركة التأمين «${data.company.name}» وربطها بحساب الذمم ${data.company.receivableAccountCode}.`
            : `تمت إضافة شركة التأمين «${data.company.name}» بنسبة تغطية مرجعية ${data.company.defaultCoveragePercent}% وحساب ذمم ${data.company.receivableAccountCode}.`,
      });
      await load();
    } catch {
      setNotice({ tone: "error", text: "تعذّر الاتصال بالخادم أثناء حفظ الإعدادات." });
    } finally {
      setSaving(false);
    }
  }

  async function handleToggleActive(company: InsuranceCompany) {
    if (!isAdmin || togglingId !== null) return;
    setTogglingId(company.id);
    setNotice(null);
    try {
      const res = await fetch(`/api/insurance/companies/${company.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ isActive: !company.isActive }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setNotice({ tone: "error", text: data.message ?? "تعذّر تحديث حالة الشركة." });
        return;
      }
      setNotice({
        tone: "ok",
        text: data.company.isActive
          ? `تم تفعيل شركة التأمين «${data.company.name}» لإتاحتها في شاشة الفوترة والموافقات.`
          : `تم إيقاف شركة التأمين «${data.company.name}» مع الحفاظ الكامل على سجل ذممها وموافقاتها السابقة.`,
      });
      await load();
    } catch {
      setNotice({ tone: "error", text: "تعذّر الاتصال بالخادم." });
    } finally {
      setTogglingId(null);
    }
  }

  return (
    <div className="space-y-6" data-testid="insurance-settings-workspace">
      {/* Header & Breadcrumb */}
      <header className="flex flex-wrap items-start justify-between gap-4 border-b border-slate-200 pb-4">
        <div className="space-y-1">
          <nav aria-label="مسار التنقل" className="flex items-center gap-1.5 text-xs text-slate-500">
            <Link href="/finance" className="hover:text-navy-900 hover:underline">
              المالية
            </Link>
            <span>/</span>
            <Link href="/finance/insurance" className="hover:text-navy-900 hover:underline">
              ذمم شركات التأمين
            </Link>
            <span>/</span>
            <span className="font-bold text-slate-800">إعدادات شركات التأمين</span>
          </nav>
          <h1 className="text-xl font-black tracking-tight text-navy-900">
            إعدادات شركات التأمين والربط المالي
          </h1>
          <p className="text-xs leading-5 text-slate-600">
            تعريف شركات التأمين المعتمدة، نسب التغطية المرجعية للفوترة، وحسابات الذمم والأصول المرتبطة بكل شركة في شجرة الحسابات.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Link
            href="/finance/insurance"
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50"
          >
            <ArrowRight className="h-3.5 w-3.5" />
            كشف ذمم الشركات
          </Link>
          <button
            type="button"
            onClick={() => void load()}
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            تحديث
          </button>
          {isAdmin ? (
            <button
              type="button"
              onClick={openCreateModal}
              data-testid="add-insurance-company-btn"
              className="btn-primary inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-bold"
            >
              <Plus className="h-4 w-4" />
              إضافة شركة تأمين
            </button>
          ) : null}
        </div>
      </header>

      {/* Owner Policy Strip */}
      <section className="rounded-xl border border-slate-200 bg-slate-50 px-4 py-3 text-xs text-slate-700">
        <div className="flex items-start gap-2.5">
          <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-navy-800" />
          <p className="leading-5">
            <strong className="font-extrabold text-navy-900">قاعدة الفوترة والربط المحاسبي:</strong>{" "}
            نسبة التغطية المحددة هنا تُستخدم كمرجع سريع في شاشة الفوترة واعتماد الخطط فقط، ولا تُنقل أي ذمة إلى حساب شركة التأمين (
            <span className="font-mono font-bold">1202–1205</span>) إلا بعد تسجيل موافقة رسمية موثّقة برقم وتاريخ ومبلغ معتمد.
          </p>
        </div>
      </section>

      {notice ? (
        <div
          role={notice.tone === "error" ? "alert" : "status"}
          className={`flex items-center justify-between gap-2 rounded-xl border px-4 py-3 text-xs font-bold ${
            notice.tone === "error"
              ? "border-red-200 bg-red-50 text-red-800"
              : "border-emerald-200 bg-emerald-50 text-emerald-900"
          }`}
        >
          <span>{notice.text}</span>
          <button type="button" onClick={() => setNotice(null)} className="text-current opacity-70 hover:opacity-100">
            إغلاق
          </button>
        </div>
      ) : null}

      {/* KPI Summary Row */}
      <section aria-label="مؤشرات شركات التأمين" className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-2xl border border-slate-200 bg-white p-4">
          <div className="flex items-center justify-between text-xs font-bold text-slate-500">
            <span>إجمالي الشركات المسجّلة</span>
            <Building2 className="h-4 w-4 text-slate-400" />
          </div>
          <p className="mt-2 text-2xl font-black tabular-nums text-navy-900">{metrics.total}</p>
          <p className="mt-1 text-[11px] text-slate-500">شركات متاحة للربط مع الفواتير والخطط</p>
        </div>

        <div className="rounded-2xl border border-slate-200 bg-white p-4">
          <div className="flex items-center justify-between text-xs font-bold text-slate-500">
            <span>الشركات النشطة للفوترة</span>
            <CheckCircle2 className="h-4 w-4 text-emerald-600" />
          </div>
          <p className="mt-2 text-2xl font-black tabular-nums text-emerald-700">{metrics.activeCount}</p>
          <p className="mt-1 text-[11px] text-slate-500">تظهر في نافذة توثيق الموافقات</p>
        </div>

        <div className="rounded-2xl border border-slate-200 bg-white p-4">
          <div className="flex items-center justify-between text-xs font-bold text-slate-500">
            <span>متوسط نسبة التغطية المرجعية</span>
            <Percent className="h-4 w-4 text-navy-700" />
          </div>
          <p className="mt-2 text-2xl font-black tabular-nums text-navy-900">{metrics.avgCoverage}%</p>
          <p className="mt-1 text-[11px] text-slate-500">متوسط الشركات النشطة حاليًا</p>
        </div>

        <div className="rounded-2xl border border-slate-200 bg-white p-4">
          <div className="flex items-center justify-between text-xs font-bold text-slate-500">
            <span>حسابات الذمم المربوطة</span>
            <Landmark className="h-4 w-4 text-slate-400" />
          </div>
          <p className="mt-2 text-2xl font-black tabular-nums text-navy-900">
            {metrics.distinctReceivableAccounts}
          </p>
          <p className="mt-1 text-[11px] text-slate-500">ضمن دليل الذمم المدينة (1202–1205)</p>
        </div>
      </section>

      {/* Filter & Search Bar */}
      <section className="overflow-hidden rounded-2xl border border-slate-200 bg-white">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 bg-slate-50/70 px-4 py-3">
          <div className="relative min-w-[240px] flex-1 max-w-md">
            <Search className="pointer-events-none absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="ابحث بالاسم أو الرمز أو رقم الحساب..."
              className="input w-full pr-9 text-xs"
            />
          </div>
          <div className="inline-flex rounded-xl border border-slate-200 bg-white p-0.5 text-xs font-bold">
            {(
              [
                { id: "all", label: `الكل (${companies.length})` },
                { id: "active", label: `النشطة (${metrics.activeCount})` },
                { id: "inactive", label: `الموقوفة (${metrics.total - metrics.activeCount})` },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setStatusFilter(tab.id)}
                className={`rounded-lg px-3 py-1.5 transition-colors tabular-nums ${
                  statusFilter === tab.id
                    ? "bg-navy-900 text-white"
                    : "text-slate-600 hover:bg-slate-50 hover:text-navy-900"
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </div>

        {/* Companies Table */}
        {loading ? (
          <div className="p-8 text-center text-xs text-slate-500">جارٍ تحميل شركات التأمين...</div>
        ) : filtered.length === 0 ? (
          <div className="p-10 text-center">
            <p className="text-sm font-bold text-slate-700">لا توجد شركات تأمين مطابقة للعرض الحالي.</p>
            <p className="mt-1 text-xs text-slate-500">
              {isAdmin
                ? "ابدأ بإضافة شركة تأمين وتحديد نسبة التغطية المرجعية وحسابات الربط المالي."
                : "يمكن لمدير النظام إضافة شركات التأمين وضبط ربطها المحاسبي."}
            </p>
            {isAdmin && companies.length === 0 ? (
              <button
                type="button"
                onClick={openCreateModal}
                className="btn-primary mt-4 inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-bold"
              >
                <Plus className="h-4 w-4" />
                إضافة أول شركة تأمين
              </button>
            ) : null}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-right text-xs">
              <thead className="border-b border-slate-200 bg-slate-50 text-[11px] font-bold text-slate-600">
                <tr>
                  <th className="px-4 py-3">الشركة والتواصل</th>
                  <th className="px-4 py-3">العملة</th>
                  <th className="px-4 py-3">نسبة التغطية المرجعية</th>
                  <th className="px-4 py-3">حساب الذمم المدينة</th>
                  <th className="px-4 py-3">حساب أصل التحصيل</th>
                  <th className="px-4 py-3">الحالة</th>
                  {isAdmin ? <th className="px-4 py-3 text-left">إجراءات</th> : null}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filtered.map((company) => (
                  <tr
                    key={company.id}
                    data-testid={`insurance-company-row-${company.id}`}
                    className={company.isActive ? "bg-white hover:bg-slate-50/60" : "bg-slate-50/70 text-slate-500"}
                  >
                    <td className="px-4 py-3.5 align-top">
                      <div className="flex items-center gap-2">
                        <span className="font-extrabold text-navy-900">{company.name}</span>
                        {company.code ? (
                          <span className="font-mono text-[11px] font-bold text-slate-500" dir="ltr">
                            [{company.code}]
                          </span>
                        ) : null}
                      </div>
                      <p className="mt-0.5 text-[11px] text-slate-500">
                        {[company.contactPerson, company.phone, company.email].filter(Boolean).join(" · ") ||
                          "بلا بيانات تواصل إضافية"}
                      </p>
                      {company.note ? (
                        <p className="mt-1 text-[11px] text-slate-500">{company.note}</p>
                      ) : null}
                    </td>
                    <td className="px-4 py-3.5 align-top font-bold text-slate-700">
                      {CURRENCY_LABEL[company.defaultCurrency]}
                    </td>
                    <td className="px-4 py-3.5 align-top tabular-nums">
                      <span className="text-sm font-black text-navy-900">
                        {company.defaultCoveragePercent}%
                      </span>
                      <p className="mt-0.5 text-[11px] text-slate-500">
                        {company.maxCoverageMinor !== null
                          ? `سقف الفاتورة: ${formatMoney(company.maxCoverageMinor, company.defaultCurrency)}`
                          : "بلا سقف مسبق للفاتورة"}
                      </p>
                    </td>
                    <td className="px-4 py-3.5 align-top">
                      <span className="font-mono font-bold text-navy-900" dir="ltr">
                        {company.receivableAccountCode}
                      </span>
                      <p className="mt-0.5 text-[11px] text-slate-600">
                        {ACCOUNT_BY_CODE.get(company.receivableAccountCode)?.name ?? "ذمم شركات التأمين"}
                      </p>
                    </td>
                    <td className="px-4 py-3.5 align-top">
                      <span className="font-mono font-bold text-navy-900" dir="ltr">
                        {company.settlementAssetAccountCode}
                      </span>
                      <p className="mt-0.5 text-[11px] text-slate-600">
                        {ACCOUNT_BY_CODE.get(company.settlementAssetAccountCode)?.name ?? "حساب التحصيل"}
                      </p>
                    </td>
                    <td className="px-4 py-3.5 align-top">
                      <span
                        className={`font-bold ${
                          company.isActive ? "text-emerald-700" : "text-slate-500"
                        }`}
                      >
                        {company.isActive ? "نشطة" : "موقوفة"}
                      </span>
                    </td>
                    {isAdmin ? (
                      <td className="px-4 py-3.5 align-top text-left">
                        <div className="inline-flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => openEditModal(company)}
                            data-testid={`edit-company-${company.id}`}
                            className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-[11px] font-bold text-navy-900 hover:bg-slate-50"
                          >
                            <Pencil className="h-3 w-3" />
                            تعديل
                          </button>
                          <button
                            type="button"
                            disabled={togglingId === company.id}
                            onClick={() => void handleToggleActive(company)}
                            className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-[11px] font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                          >
                            {company.isActive ? "إيقاف" : "تفعيل"}
                          </button>
                          <OwnerRecordActionMenu
                            entityKind="insurance_company"
                            entityId={company.id}
                            entityLabel={company.name}
                            onTriggerAlternative={company.isActive ? () => void handleToggleActive(company) : undefined}
                          />
                        </div>
                      </td>
                    ) : null}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Add / Edit Company Modal */}
      {modalOpen && isAdmin ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4 overflow-y-auto"
          role="dialog"
          aria-modal="true"
          aria-label={form.id !== null ? "تعديل إعدادات شركة التأمين" : "إضافة شركة تأمين جديدة"}
          data-testid="insurance-company-modal"
        >
          <div className="my-8 w-full max-w-2xl rounded-2xl border border-slate-200 bg-white p-6 shadow-xl" dir="rtl">
            <div className="mb-5 flex items-start justify-between gap-3 border-b border-slate-100 pb-3">
              <div>
                <h2 className="text-base font-black text-navy-900">
                  {form.id !== null ? "تعديل إعدادات شركة التأمين" : "إضافة شركة تأمين جديدة"}
                </h2>
                <p className="mt-0.5 text-xs text-slate-500">
                  اضبط بيانات الشركة ونسبة التغطية المرجعية وحسابات الذمم والأصول المرتبطة بها في الدليل المحاسبي.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setModalOpen(false)}
                className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
                aria-label="إغلاق"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <form onSubmit={(e) => void handleSubmit(e)} className="space-y-5">
              {/* Section 1: Company Info */}
              <fieldset className="space-y-3">
                <legend className="text-xs font-extrabold text-navy-900">1. بيانات الشركة والتواصل</legend>
                <div className="grid gap-3 sm:grid-cols-2">
                  <div>
                    <label className="mb-1 block text-xs font-bold text-slate-700">اسم شركة التأمين *</label>
                    <input
                      type="text"
                      className="input w-full text-xs"
                      value={form.name}
                      onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
                      placeholder="مثال: الشركة اليمنية للتأمين الطبي"
                      required
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-xs font-bold text-slate-700">الرمز التعريفي (اختياري)</label>
                    <input
                      type="text"
                      className="input w-full font-mono text-xs"
                      dir="ltr"
                      value={form.code}
                      onChange={(e) => setForm((f) => ({ ...f, code: e.target.value }))}
                      placeholder="YEM-MED-01"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-xs font-bold text-slate-700">العملة الافتراضية للتعاقد</label>
                    <select
                      className="input w-full text-xs"
                      value={form.defaultCurrency}
                      onChange={(e) => {
                        const nextCurrency = e.target.value as Currency;
                        const defaultBankByCur: Record<Currency, string> = {
                          YER: "1111",
                          SAR: "1112",
                          USD: "1113",
                        };
                        setForm((f) => ({
                          ...f,
                          defaultCurrency: nextCurrency,
                          settlementAssetAccountCode: defaultBankByCur[nextCurrency],
                        }));
                      }}
                    >
                      {CURRENCIES.map((cur) => (
                        <option key={cur} value={cur}>
                          {CURRENCY_LABEL[cur]} ({cur})
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="mb-1 block text-xs font-bold text-slate-700">مسؤول التواصل</label>
                    <input
                      type="text"
                      className="input w-full text-xs"
                      value={form.contactPerson}
                      onChange={(e) => setForm((f) => ({ ...f, contactPerson: e.target.value }))}
                      placeholder="اسم المنسّق أو مسؤول المطالبات"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-xs font-bold text-slate-700">رقم الهاتف</label>
                    <input
                      type="text"
                      className="input w-full text-xs"
                      dir="ltr"
                      value={form.phone}
                      onChange={(e) => setForm((f) => ({ ...f, phone: e.target.value }))}
                      placeholder="01-000000"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-xs font-bold text-slate-700">البريد الإلكتروني</label>
                    <input
                      type="email"
                      className="input w-full text-xs"
                      dir="ltr"
                      value={form.email}
                      onChange={(e) => setForm((f) => ({ ...f, email: e.target.value }))}
                      placeholder="claims@insurer.example"
                    />
                  </div>
                </div>
              </fieldset>

              {/* Section 2: Coverage Rules */}
              <fieldset className="space-y-3 border-t border-slate-100 pt-4">
                <legend className="text-xs font-extrabold text-navy-900">2. نسبة التغطية المرجعية وحدود الفاتورة</legend>
                <div className="grid gap-3 sm:grid-cols-2">
                  <div>
                    <label className="mb-1 block text-xs font-bold text-slate-700">
                      نسبة التغطية المرجعية (%) *
                    </label>
                    <input
                      type="number"
                      min={0}
                      max={100}
                      step={1}
                      className="input w-full text-xs tabular-nums"
                      value={form.defaultCoveragePercent}
                      onChange={(e) => setForm((f) => ({ ...f, defaultCoveragePercent: e.target.value }))}
                      required
                    />
                    <div className="mt-1.5 flex flex-wrap gap-1.5">
                      {QUICK_COVERAGE_PRESETS.map((pct) => (
                        <button
                          key={pct}
                          type="button"
                          onClick={() => setForm((f) => ({ ...f, defaultCoveragePercent: String(pct) }))}
                          className={`rounded-md border px-2 py-0.5 text-[11px] font-bold tabular-nums ${
                            form.defaultCoveragePercent === String(pct)
                              ? "border-navy-900 bg-navy-900 text-white"
                              : "border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100"
                          }`}
                        >
                          {pct}%
                        </button>
                      ))}
                    </div>
                  </div>
                  <div>
                    <label className="mb-1 block text-xs font-bold text-slate-700">
                      سقف التغطية الأقصى للفاتورة ({CURRENCY_LABEL[form.defaultCurrency]}) — اختياري
                    </label>
                    <input
                      type="text"
                      inputMode="decimal"
                      className="input w-full text-xs tabular-nums"
                      value={form.maxCoverageInput}
                      onChange={(e) => setForm((f) => ({ ...f, maxCoverageInput: e.target.value }))}
                      placeholder="اتركه فارغًا لعدم تقييد السقف"
                    />
                    <p className="mt-1 text-[11px] text-slate-500">
                      تُقترح هذه النسبة عند توثيق الموافقة في الفوترة فقط ولا تنقل أي ذمة تلقائيًا دون خطاب موافقة رسمي.
                    </p>
                  </div>
                </div>
              </fieldset>

              {/* Section 3: Financial Account Linkage */}
              <fieldset className="space-y-3 border-t border-slate-100 pt-4">
                <legend className="text-xs font-extrabold text-navy-900">
                  3. الربط المالي (حسابات الأصول والذمم في شجرة الحسابات)
                </legend>
                <div className="grid gap-3 sm:grid-cols-2">
                  <div>
                    <label className="mb-1 block text-xs font-bold text-slate-700">
                      حساب الذمم المدينة للشركة *
                    </label>
                    <select
                      className="input w-full text-xs"
                      value={form.receivableAccountCode}
                      onChange={(e) => setForm((f) => ({ ...f, receivableAccountCode: e.target.value }))}
                      required
                    >
                      {INSURANCE_RECEIVABLE_ACCOUNT_CODES.map((code) => (
                        <option key={code} value={code}>
                          {accountLabel(code)}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="mb-1 block text-xs font-bold text-slate-700">
                      حساب الأصل المالي الافتراضي للتحصيل (بنك / صندوق) *
                    </label>
                    <select
                      className="input w-full text-xs"
                      value={form.settlementAssetAccountCode}
                      onChange={(e) => setForm((f) => ({ ...f, settlementAssetAccountCode: e.target.value }))}
                      required
                    >
                      {INSURANCE_ASSET_ACCOUNT_CODES.map((code) => (
                        <option key={code} value={code}>
                          {accountLabel(code)}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                {/* Live Double-Entry Preview */}
                <div className="rounded-xl border border-slate-200 bg-slate-50 p-3 text-[11px] text-slate-700 space-y-1.5">
                  <p className="font-extrabold text-navy-900">معاينة التوجيه المحاسبي التلقائي لهذه الشركة:</p>
                  <p>
                    <span className="font-bold text-slate-800">عند توثيق الموافقة:</span>{" "}
                    مدين <span className="font-mono font-bold text-navy-900">{accountLabel(form.receivableAccountCode)}</span>{" "}
                    ← دائن <span className="font-mono font-bold text-navy-900">{accountLabel(AR_ACCOUNT)}</span>{" "}
                    (بلا إيراد إضافي ولا نقد)
                  </p>
                  <p>
                    <span className="font-bold text-slate-800">عند تحصيل دفعة الشركة:</span>{" "}
                    مدين <span className="font-mono font-bold text-navy-900">{accountLabel(form.settlementAssetAccountCode)}</span>{" "}
                    ← دائن <span className="font-mono font-bold text-navy-900">{accountLabel(form.receivableAccountCode)}</span>{" "}
                    (مع فصل العملات تلقائيًا حسب عملة الفاتورة)
                  </p>
                </div>
              </fieldset>

              {/* Note & Status */}
              <div className="grid gap-3 border-t border-slate-100 pt-4 sm:grid-cols-3">
                <div className="sm:col-span-2">
                  <label className="mb-1 block text-xs font-bold text-slate-700">ملاحظات العقد (اختياري)</label>
                  <input
                    type="text"
                    className="input w-full text-xs"
                    maxLength={500}
                    value={form.note}
                    onChange={(e) => setForm((f) => ({ ...f, note: e.target.value }))}
                    placeholder="شروط المطالبة أو دورة التسوية الشهرية..."
                  />
                </div>
                <div className="flex items-end">
                  <label className="flex items-center gap-2 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-bold text-slate-700 w-full cursor-pointer">
                    <input
                      type="checkbox"
                      checked={form.isActive}
                      onChange={(e) => setForm((f) => ({ ...f, isActive: e.target.checked }))}
                    />
                    الشركة نشطة للفوترة
                  </label>
                </div>
              </div>

              <div className="flex items-center justify-end gap-2 border-t border-slate-100 pt-4">
                <button
                  type="button"
                  onClick={() => setModalOpen(false)}
                  disabled={saving}
                  className="rounded-xl border border-slate-200 px-4 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50"
                >
                  إلغاء
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  data-testid="save-insurance-company-btn"
                  className="btn-primary rounded-xl px-5 py-2 text-xs font-bold disabled:opacity-50"
                >
                  {saving ? "جارٍ الحفظ..." : form.id !== null ? "حفظ التعديلات" : "إضافة الشركة وحفظ الربط"}
                </button>
              </div>
            </form>
          </div>
        </div>
      ) : null}
    </div>
  );
}
