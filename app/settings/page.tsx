"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useState } from "react";
import { DisplayVoicePreview } from "@/components/settings/DisplayVoicePreview";
import { LoginPhotoEditor } from "@/components/settings/LoginPhotoEditor";
import { LOGIN_PHOTO_KEYS } from "@/lib/login-photo";
import { ClinicHoursEditor } from "@/components/settings/ClinicHoursEditor";
import { AnnouncementsManager } from "@/components/AnnouncementsManager";
import { InstallApp } from "@/components/InstallApp";
import { PageHeader } from "@/components/PageHeader";
import { useSession } from "@/components/SessionProvider";
import { Modal } from "@/components/Modal";
import {
  CATEGORY_LABEL,
  definitionsInCategory,
  searchDefinitions,
  visibleCategories,
  type SettingCategory,
  type SettingDefinition,
} from "@/lib/settings-definitions";
import { canManageCategory, roleCan } from "@/lib/settings-permissions";
import {
  formatSettingValue,
  isDefaultSettingValue,
  optionLabel,
  settingControlKind,
} from "@/lib/settings-ui";
import { CLINIC_HOURS_KEYS, validateSettingSet, validateTypedSetting } from "@/lib/settings-validate";
import { SETTING_KEY_CLASSES, SETTING_WRITE_REQUIREMENT } from "@/lib/settings-capabilities";

interface SettingsSnapshot {
  values: Record<string, string>;
  versions: Record<string, string | null>;
  secrets: Record<string, boolean>;
  /** Canonical session only: the keys the server says this account may write now
   * (`__canWrite`, same snapshot as the values). Display only; every write re-proves. */
  canWrite: ReadonlySet<string> | null;
}

/** Owner-only setting classes (lib/settings-capabilities.ts), shown as such to delegates. */
function ownerOnlySetting(key: string): boolean {
  const entry = Object.prototype.hasOwnProperty.call(SETTING_KEY_CLASSES, key) ? SETTING_KEY_CLASSES[key] : undefined;
  return entry !== undefined && "ownerOnly" in SETTING_WRITE_REQUIREMENT[entry.class];
}

interface MePayload { role?: string | null; displayName?: string | null; }

interface ManualBackupPayload {
  ok?: boolean;
  reason?: string;
  message?: string;
  backup?: {
    status?: string;
    createdAt?: string;
    archiveBytes?: number;
    documentCount?: number;
  };
  replicationStatus?: string;
}

type EditMode = "edit" | "reset";

interface EditorState {
  definition: SettingDefinition;
  mode: EditMode;
  draft: string;
  reason: string;
  conflict: null | { attempted: string; current: string };
}

const CATEGORY_HELP: Partial<Record<SettingCategory, string>> = {
  general: "هوية المركز والبيانات التي تظهر في التقارير والسندات.",
  hours: "أوقات العمل التي تعتمد عليها الشاشات التشغيلية.",
  scheduling: "قواعد الحجز والمدد المرتبطة بالتشغيل الحالي.",
  capacity: "موارد المركز المستخدمة فعليًا اليوم.",
  patient_workflow: "قواعد متابعة المريض بعد الزيارة والمواعيد المتأخرة.",
  clinical: "حدود الملفات والتنبيهات ذات الصلة بالسجل السريري والمخزون.",
  finance: "سياسات مالية حساسة؛ بعضها يتطلب سببًا موثقًا عند التغيير.",
  reception: "الانتظار وشاشة الصالة والضبط اليومي للاستقبال.",
  staff: "سياسات الرؤية والصلاحيات التي يفرضها الخادم.",
  branding: "النصوص والهوية الظاهرة للمريض.",
  backup: "سياسة النسخ الاحتياطي؛ لا تُكشف أسرار أو مفاتيح تشفير هنا.",
};

const SPECIALIZED_LINKS = [
  ["/settings/users", "الطاقم والصلاحيات"],
  ["/settings/owner-setup", "إعداد حساب المالك"],
  ["/settings/ortho-privacy", "خصوصية وصلاحيات وحدة التقويم"],
  ["/finance/insurance/settings", "شركات التأمين والتغطية"],
  ["/settings/appointment-services", "خدمات المواعيد وأنواع الزيارات"],
  ["/settings/service-materials", "ربط الخدمات بالمواد"],
  ["/settings/finance-expenses", "بنود وميزانيات المصروفات"],
  ["/settings/material-rates", "نسب إهلاك المواد"],
  ["/settings/laboratories", "المختبرات"],
  ["/settings/lab-services", "دليل خدمات المختبر"],
  ["/settings/lab-pricing", "تسعير المختبر"],
  ["/settings/export", "النسخ والتصدير"],
  ["/settings/reset", "إعادة الضبط (مسح البيانات التجريبية)"],
  ["/settings/import", "استيراد مرضى المركز القديم"],
  ["/settings/patient-numbering", "ترقيم ملفات المرضى والأرشفة"],
  ["/settings/ai", "الذكاء الاصطناعي"],
  ["/settings/messaging", "قنوات الرسائل: واتساب، الرسائل النصية، البريد"],
] as const;

function parseSettingsPayload(payload: Record<string, unknown>): SettingsSnapshot {
  const values: Record<string, string> = {};
  for (const definition of searchDefinitions("")) {
    const value = payload[definition.key];
    if (typeof value === "string") values[definition.key] = value;
  }
  const versions = payload.__versions && typeof payload.__versions === "object"
    ? payload.__versions as Record<string, string | null>
    : {};
  const secrets = payload.__secrets && typeof payload.__secrets === "object"
    ? payload.__secrets as Record<string, boolean>
    : {};
  const canWrite = Array.isArray(payload.__canWrite)
    ? new Set(payload.__canWrite.filter((key): key is string => typeof key === "string"))
    : null;
  return { values, versions, secrets, canWrite };
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  return response.json().catch(() => ({})) as Promise<Record<string, unknown>>;
}

function formatBackupBytes(bytes: number | undefined): string | null {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return null;
  if (bytes < 1024) return `${bytes} بايت`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} كيلوبايت`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} ميجابايت`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} جيجابايت`;
}

function SettingInput({ definition, value, onChange }: {
  definition: SettingDefinition;
  value: string;
  onChange: (value: string) => void;
}) {
  const kind = settingControlKind(definition);
  const common = "mt-2 w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm outline-none transition focus:border-brand-blue focus:ring-2 focus:ring-brand-blue/10";

  if (definition.sensitivity === "secret") {
    return <input aria-label={definition.label} type="password" autoComplete="new-password" autoFocus value={value}
      onChange={(event) => onChange(event.target.value)} className={common} placeholder="أدخل قيمة جديدة — القيمة الحالية لا يمكن إظهارها" />;
  }
  if (kind === "toggle") {
    return (
      <div className="mt-2 grid grid-cols-2 gap-2" role="group" aria-label={definition.label}>
        {["true", "false"].map((item) => (
          <button key={item} type="button" autoFocus={item === "true"} onClick={() => onChange(item)}
            aria-pressed={value === item}
            className={`rounded-xl border px-3 py-2 text-sm font-bold transition ${value === item ? "border-brand-blue bg-brand-blue/10 text-brand-blue" : "border-slate-200 bg-white text-slate-600 hover:bg-slate-50"}`}>
            {item === "true" ? "مفعّل" : "متوقف"}
          </button>
        ))}
      </div>
    );
  }
  if (kind === "select") {
    return (
      <select aria-label={definition.label} autoFocus value={value} onChange={(event) => onChange(event.target.value)} className={common}>
        {(definition.options ?? []).map((option) => <option key={option} value={option}>{optionLabel(option)}</option>)}
      </select>
    );
  }
  if (kind === "textarea") {
    return <textarea aria-label={definition.label} autoFocus value={value} onChange={(event) => onChange(event.target.value)}
      rows={5} className={common} />;
  }
  const inputType = kind === "number" ? "number" : kind === "time" ? "time" : kind === "date" ? "date" : "text";
  return (
    <input aria-label={definition.label} autoFocus type={inputType} value={value} onChange={(event) => onChange(event.target.value)}
      min={kind === "number" ? definition.min : undefined} max={kind === "number" ? definition.max : undefined}
      step={definition.type === "DECIMAL" ? "any" : kind === "number" ? "1" : undefined} className={common} />
  );
}

export default function SettingsPage() {
  const router = useRouter();
  const session = useSession();
  // Canonical identity (owner decision 5): editability comes from the server's
  // per-key answer, never from a role label; screens not yet canonical are not linked.
  const canonical = session?.canonical === true;
  const categories = useMemo(() => visibleCategories(), []);
  const [selectedCategory, setSelectedCategory] = useState<SettingCategory>(categories[0] ?? "general");
  const [snapshot, setSnapshot] = useState<SettingsSnapshot>({ values: {}, versions: {}, secrets: {}, canWrite: null });
  const [role, setRole] = useState<string | null>(null);
  const [displayName, setDisplayName] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [categoriesOpen, setCategoriesOpen] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [backupRunning, setBackupRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [editor, setEditor] = useState<EditorState | null>(null);

  const fetchSnapshot = useCallback(async (): Promise<SettingsSnapshot> => {
    const response = await fetch("/api/settings", { cache: "no-store" });
    const payload = await readJson(response);
    if (!response.ok) throw new Error(typeof payload.message === "string" ? payload.message : "تعذّر تحميل الإعدادات.");
    return parseSettingsPayload(payload);
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [nextSnapshot, meResponse] = await Promise.all([
        fetchSnapshot(),
        fetch("/api/auth/me", { cache: "no-store" }),
      ]);
      const me = await readJson(meResponse) as MePayload;
      if (!meResponse.ok) throw new Error("تعذّر التحقق من صلاحيات المستخدم.");
      setSnapshot(nextSnapshot);
      setRole(typeof me.role === "string" ? me.role : null);
      setDisplayName(typeof me.displayName === "string" ? me.displayName : null);
      setError(null);
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : "تعذّر تحميل الإعدادات.");
    } finally {
      setLoading(false);
    }
  }, [fetchSnapshot]);

  useEffect(() => { void load(); }, [load]);

  const searchResults = useMemo(() => {
    if (!query.trim()) return definitionsInCategory(selectedCategory);
    const visible = new Set(categories);
    return searchDefinitions(query).filter((definition) => visible.has(definition.category));
  }, [categories, query, selectedCategory]);

  const openEditor = (definition: SettingDefinition, mode: EditMode) => {
    const current = snapshot.values[definition.key] ?? definition.defaultValue;
    setEditor({
      definition,
      mode,
      draft: definition.sensitivity === "secret" ? "" : mode === "reset" ? definition.defaultValue : current,
      reason: "",
      conflict: null,
    });
    setError(null);
    setSuccess(null);
  };

  const editorProblem = useMemo(() => {
    if (!editor || editor.mode === "reset") return null;
    const typed = validateTypedSetting(editor.definition.key, editor.draft);
    if (typed) return typed;
    return validateSettingSet({ [editor.definition.key]: editor.draft }, snapshot.values);
  }, [editor, snapshot.values]);

  const submitEditor = useCallback(async () => {
    if (!editor || saving) return;
    if (editor.definition.requiresReason && !editor.reason.trim()) {
      setError("هذا التغيير حساس ويحتاج سببًا واضحًا قبل الحفظ.");
      return;
    }
    if (editor.mode === "edit" && editorProblem) {
      setError(editorProblem);
      return;
    }

    setSaving(true);
    setError(null);
    setSuccess(null);
    const key = editor.definition.key;
    const attempted = editor.mode === "reset" ? editor.definition.defaultValue : editor.draft;
    try {
      const body = editor.mode === "reset"
        ? { action: "reset", keys: [key], __versions: { [key]: snapshot.versions[key] ?? null }, reason: editor.reason.trim() || null }
        : { [key]: editor.draft, __versions: { [key]: snapshot.versions[key] ?? null }, __reason: editor.reason.trim() || null };
      const response = await fetch("/api/settings", {
        method: editor.mode === "reset" ? "POST" : "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const payload = await readJson(response);
      if (response.status === 409) {
        const latest = await fetchSnapshot();
        setSnapshot(latest);
        setEditor((current) => current ? {
          ...current,
          conflict: { attempted, current: latest.values[key] ?? current.definition.defaultValue },
        } : current);
        setError("تغيّر هذا الإعداد بعد فتحه. راجع القيمة الحالية قبل اتخاذ قرار جديد.");
        return;
      }
      if (!response.ok) {
        setError(typeof payload.message === "string" ? payload.message : "تعذّر حفظ الإعداد.");
        return;
      }
      const latest = await fetchSnapshot();
      setSnapshot(latest);
      setEditor(null);
      setSuccess(editor.mode === "reset" ? "أُعيد الإعداد إلى قيمته الافتراضية وسُجّل الحدث." : "حُفظ الإعداد وسُجّل التغيير.");
      router.refresh();
    } catch {
      setError("تعذّر الاتصال بالخادم. بقي تعديلك في النافذة ولم يُعتبر محفوظًا.");
    } finally {
      setSaving(false);
    }
  }, [editor, editorProblem, fetchSnapshot, router, saving, snapshot.versions]);

  const runManualBackup = useCallback(async () => {
    if (backupRunning) return;
    setBackupRunning(true);
    setError(null);
    setSuccess(null);
    try {
      const response = await fetch("/api/settings/backup/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
      });
      const payload = await readJson(response) as ManualBackupPayload;
      if (!response.ok || !payload.ok || payload.backup?.status !== "verified") {
        const reasonMessage = payload.reason === "backup-disabled"
          ? "نظام النسخ الاحتياطي متوقف. فعّله أولًا ثم أعد المحاولة."
          : payload.reason === "backup-busy" || payload.reason === "locked"
            ? "توجد دورة نسخ احتياطي جارية الآن. انتظر اكتمالها ثم حدّث الصفحة."
            : payload.reason === "not-runnable"
              ? "تعذّر بدء دورة النسخ الآن. حاول مرة أخرى بعد قليل."
              : null;
        setError(payload.message ?? reasonMessage ?? "فشل إنشاء النسخة الاحتياطية على القرص الدائم.");
        return;
      }

      const details = [
        formatBackupBytes(payload.backup.archiveBytes),
        typeof payload.backup.documentCount === "number" ? `${payload.backup.documentCount} ملف/مستند` : null,
        payload.replicationStatus ? `الحالة: ${payload.replicationStatus}` : null,
      ].filter(Boolean).join(" · ");
      setSuccess(`اكتملت النسخة الاحتياطية وتحقق النظام من سلامتها (Verified).${details ? ` ${details}` : ""}`);
    } catch {
      setError("تعذّر الاتصال بالخادم أثناء إنشاء النسخة الاحتياطية.");
    } finally {
      setBackupRunning(false);
    }
  }, [backupRunning]);

  const canViewHistory = !canonical && roleCan(role, "settings.view_history");
  const mayEdit = (definition: SettingDefinition) => canonical
    ? Boolean(snapshot.canWrite?.has(definition.key))
    : Boolean(role && canManageCategory(role, definition.category) && !definition.systemLocked);
  const canEditAny = canonical ? (snapshot.canWrite?.size ?? 0) > 0 : Boolean(role && canManageCategory(role, "general"));
  const hoursEditable = canonical
    ? CLINIC_HOURS_KEYS.every((key) => snapshot.canWrite?.has(key))
    : Boolean(role && canManageCategory(role, "hours"));
  const staffTab = canonical && (session?.isOwner === true || (session?.capabilities ?? []).includes("staff.view"));

  const headerLinks = canonical ? [
    { href: "/settings", label: "العيادة والتشغيل والمالية", current: true },
    ...(staffTab ? [{ href: "/staff-access", label: "الطاقم والصلاحيات" }] : []),
  ] : [
    { href: "/settings", label: "الإعدادات المركزية", current: true },
    ...(canViewHistory ? [{ href: "/settings/history", label: "سجل تغييرات الإعدادات" }] : []),
    { href: "/settings/users", label: "المستخدمون والصلاحيات" },
    { href: "/settings/audit", label: "سجل التدقيق العام" },
  ];

  return (
    <main className="mx-auto max-w-7xl p-4 pb-16" dir="rtl">
      <PageHeader title="الإعدادات المركزية" subtitle="سياسات المركز الفعلية من مصدر واحد — بلا مفاتيح صورية ولا تعديل مباشر للقاعدة" links={headerLinks} />

      <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-slate-200 bg-white p-4">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <p className="text-sm font-black text-navy-950">{displayName ? `مرحبًا ${displayName}` : "إدارة إعدادات المركز"}</p>
            {session?.isOwner ? (
              <span className="inline-flex items-center rounded-full bg-amber-100 px-2.5 py-0.5 text-[11px] font-black text-amber-900">
                المالك
              </span>
            ) : null}
          </div>
          <p className="mt-1 text-xs text-slate-500">{canEditAny ? (canonical ? "يمكنك تعديل المفاتيح المصرّح بها لحسابك فقط؛ كل حفظ يُتحقّق منه على الخادم ويُسجّل في التدقيق." : "يمكنك تعديل الفئات المصرح بها. التغييرات الحساسة تُسجّل مع سببها.") : "عرض للقراءة فقط حسب صلاحيات حسابك."}</p>
        </div>
        <div className="flex items-center gap-2">
          {!canonical ? <Link href="/settings/plan-templates" className="rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50">قوالب الخطط</Link> : null}
          {canViewHistory ? <Link href="/settings/history" className="rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50">سجل التغييرات</Link> : null}
          <button type="button" onClick={() => void load()} className="rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50">تحديث</button>
        </div>
      </div>

      {error ? <div role="alert" className="mb-4 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">{error}</div> : null}
      {success ? <div role="status" className="mb-4 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">{success}</div> : null}

      {loading ? (
        <section aria-busy="true" className="rounded-2xl border border-slate-200 bg-white p-10 text-center text-sm text-slate-500">جارٍ تحميل الإعدادات…</section>
      ) : (
        <div className="grid gap-4 lg:grid-cols-[260px_minmax(0,1fr)]">
          <aside className="h-fit rounded-2xl border border-slate-200 bg-white p-3 lg:sticky lg:top-4">
            <label htmlFor="settings-search" className="text-xs font-bold text-slate-700">بحث في الإعدادات</label>
            <input id="settings-search" type="search" value={query} onChange={(event) => setQuery(event.target.value)}
              placeholder="ابحث بالاسم أو الوصف…" className="mt-2 w-full rounded-xl border border-slate-300 px-3 py-2 text-sm outline-none focus:border-brand-blue focus:ring-2 focus:ring-brand-blue/10" />
            {query ? <button type="button" onClick={() => setQuery("")} className="mt-2 text-xs font-bold text-brand-blue">مسح البحث</button> : null}

            <button type="button" aria-expanded={categoriesOpen} aria-controls="settings-categories" onClick={() => setCategoriesOpen(!categoriesOpen)} className="mt-3 w-full rounded-xl bg-slate-50 px-3 py-2 text-right text-sm font-bold lg:hidden">
              الفئات · {CATEGORY_LABEL[selectedCategory]} {categoriesOpen ? "▴" : "▾"}
            </button>
            <nav id="settings-categories" aria-label="فئات الإعدادات" className={`mt-4 ${categoriesOpen ? "grid" : "hidden"} grid-cols-2 gap-2 sm:grid-cols-3 lg:grid lg:grid-cols-1`}>
              {categories.map((category) => {
                const active = !query && selectedCategory === category;
                return (
                  <button key={category} type="button" onClick={() => { setSelectedCategory(category); setQuery(""); setCategoriesOpen(false); }}
                    aria-current={active ? "page" : undefined}
                    className={`flex items-center justify-between gap-2 rounded-xl px-3 py-2 text-right text-xs font-bold transition ${active ? "bg-navy-950 text-white" : "bg-slate-50 text-slate-700 hover:bg-slate-100"}`}>
                    <span>{CATEGORY_LABEL[category]}</span>
                    <span className={active ? "text-white/70" : "text-slate-400"}>{definitionsInCategory(category).length}</span>
                  </button>
                );
              })}
            </nav>
          </aside>

          <section className="min-w-0">
            <div className="mb-3 rounded-2xl border border-slate-200 bg-white p-4">
              <h1 className="text-lg font-black text-navy-950">{query ? `نتائج البحث عن «${query}»` : CATEGORY_LABEL[selectedCategory]}</h1>
              <p className="mt-1 text-xs leading-relaxed text-slate-500">{query ? `${searchResults.length} إعدادًا مطابقًا من الفئات الظاهرة.` : CATEGORY_HELP[selectedCategory] ?? "إعدادات مستخدمة فعليًا في النظام الحالي."}</p>
            </div>

            {searchResults.length === 0 ? (
              <div className="rounded-2xl border border-dashed border-slate-300 bg-white p-10 text-center text-sm text-slate-500">لا توجد إعدادات مطابقة. لا نعرض فئات أو مفاتيح بلا مستهلك فعلي.</div>
            ) : (
              <div className="grid gap-3 xl:grid-cols-2">
                {searchResults.some((definition) => LOGIN_PHOTO_KEYS.some(key => key === definition.key)) ? (
                  <LoginPhotoEditor values={snapshot.values} versions={snapshot.versions}
                    editable={Boolean(role && canManageCategory(role, "branding"))}
                    onSaved={(payload) => {
                      setSnapshot(current => current ? {
                        ...current,
                        values: { ...current.values, ...Object.fromEntries(LOGIN_PHOTO_KEYS.map(k => [k, String(payload[k])])) },
                        versions: { ...current.versions, ...payload.__versions as Record<string, string | null> },
                      } : current);
                      router.refresh();
                    }} />
                ) : null}
                {searchResults.some((definition) => CLINIC_HOURS_KEYS.some((key) => key === definition.key)) ? (
                  <ClinicHoursEditor values={snapshot.values} versions={snapshot.versions}
                    editable={hoursEditable}
                    onSaved={(payload) => { setSnapshot(parseSettingsPayload(payload)); router.refresh(); }} />
                ) : null}
                {searchResults.filter((definition) => !LOGIN_PHOTO_KEYS.some(key => key === definition.key) && !CLINIC_HOURS_KEYS.some((key) => key === definition.key)).map((definition) => {
                  const value = snapshot.values[definition.key] ?? definition.defaultValue;
                  const editable = mayEdit(definition);
                  const isDefault = definition.sensitivity === "secret" ? false : isDefaultSettingValue(definition, value);
                  return (
                    <article key={definition.key} aria-label={definition.label} className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
                      <div className="flex min-w-0 flex-col items-start justify-between gap-3 sm:flex-row">
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <h2 className="text-sm font-black text-navy-950">{definition.label}</h2>
                            {definition.systemLocked ? <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-bold text-slate-600">محكوم بالنظام</span>
                              : definition.sensitivity !== "secret" ? <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${isDefault ? "bg-slate-100 text-slate-600" : "bg-blue-50 text-blue-700"}`}>{isDefault ? "افتراضي" : "مخصّص"}</span> : null}
                            {!editable && !definition.systemLocked ? <span className="rounded-full bg-amber-50 px-2 py-0.5 text-[10px] font-bold text-amber-800">{canonical && ownerOnlySetting(definition.key) && session?.isOwner !== true ? "للمالك فقط" : "للقراءة فقط"}</span> : null}
                          </div>
                          {definition.description ? <p className="mt-1 text-xs leading-relaxed text-slate-500">{definition.description}</p> : null}
                        </div>
                        <div className="min-w-0 max-w-full break-words text-right sm:max-w-[60%] sm:text-left [overflow-wrap:anywhere]">
                          <p className="text-base font-black text-navy-950">{formatSettingValue(definition, value, snapshot.secrets[definition.key] ?? false)}</p>
                          {definition.sensitivity !== "secret" && definition.unit ? <span className="sr-only">{definition.unit}</span> : null}
                        </div>
                      </div>

                      {definition.help ? <p className="mt-3 rounded-xl bg-slate-50 px-3 py-2 text-[11px] leading-relaxed text-slate-600">{definition.help}</p> : null}
                      {definition.impact ? <p className="mt-3 rounded-xl border border-amber-100 bg-amber-50/70 px-3 py-2 text-[11px] leading-relaxed text-amber-900"><strong>الأثر:</strong> {definition.impact}</p> : null}

                      <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-3">
                        <span className="text-[10px] text-slate-400" title={definition.key}>{CATEGORY_LABEL[definition.category]} · {definition.scope === "system" ? "النظام" : "المركز"}</span>
                        {editable ? (
                          <div className="flex items-center gap-2">
                            {definition.sensitivity !== "secret" && !isDefault ? <button type="button" onClick={() => openEditor(definition, "reset")} className="rounded-lg border border-slate-300 px-2.5 py-1.5 text-xs font-bold text-slate-600 hover:bg-slate-50">إعادة الافتراضي</button> : null}
                            <button type="button" onClick={() => openEditor(definition, "edit")} className="rounded-lg bg-navy-950 px-3 py-1.5 text-xs font-bold text-white hover:bg-navy-800">{definition.sensitivity === "secret" ? (snapshot.secrets[definition.key] ? "استبدال" : "تهيئة") : "تعديل"}</button>
                          </div>
                        ) : null}
                      </div>
                    </article>
                  );
                })}
              </div>
            )}

            {!canonical && !query && selectedCategory === "backup" && canManageCategory(role, "backup") ? (
              <div className="mt-4 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0">
                    <h2 className="text-sm font-black text-navy-950">نسخة احتياطية فورية على القرص الدائم</h2>
                    <p className="mt-1 max-w-2xl text-xs leading-relaxed text-slate-500">
                      ينشئ نسخة كاملة على Railway Volume ويجري فحص السلامة قبل اعتمادها. هذا مختلف عن «النسخ والتصدير» الذي ينزّل ملفًا إلى جهازك.
                    </p>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Link
                      href="/settings/backup#device-restore"
                      title="إدارة النسخ والاستعادة"
                      className="rounded-xl border border-slate-300 bg-white px-4 py-2.5 text-sm font-black text-navy-950 hover:bg-slate-50"
                    >
                      استعادة من جهازي
                    </Link>
                    <Link href="/settings/backup" className="rounded-xl border border-slate-300 bg-white px-4 py-2.5 text-sm font-black text-navy-950">
                      إدارة النسخ والاستعادة
                    </Link>
                    <button
                      type="button"
                      onClick={() => void runManualBackup()}
                      disabled={backupRunning || snapshot.values["backup.enabled"] !== "true"}
                      className="rounded-xl bg-navy-950 px-4 py-2.5 text-sm font-black text-white shadow-sm transition hover:bg-navy-800 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {backupRunning ? "جارٍ إنشاء النسخة…" : "نسخ الآن إلى القرص الدائم"}
                    </button>
                  </div>
                </div>
                {snapshot.values["backup.enabled"] !== "true" ? (
                  <p className="mt-3 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                    فعّل «تشغيل نظام النسخ الاحتياطي» أولًا حتى يتاح النسخ الفوري.
                  </p>
                ) : (
                  <p className="mt-3 text-[11px] leading-relaxed text-slate-400">
                    لا يغيّر هذا الزر موعد النسخ التلقائي ولا ينزّل الملف إلى جهازك؛ يشغّل دورة Manual Verified مستقلة على القرص الدائم.
                  </p>
                )}
              </div>
            ) : null}

            {!canonical && !query && selectedCategory === "reception" && canManageCategory(role, "reception") ? (
              <div className="mt-4 rounded-2xl border border-slate-200 bg-white p-4">
                <h2 className="mb-2 text-sm font-black text-navy-950">إعلانات شاشة الصالة</h2>
                <p className="mb-3 text-xs text-slate-500">الإعلانات سجلات مستقلة؛ الحقل النصّي القديم مقفل للقراءة حفاظًا على التوافق.</p>
                <AnnouncementsManager />
              </div>
            ) : null}

            {!query && selectedCategory === "general" ? (
              <div className="mt-4 rounded-2xl border border-slate-200 bg-white p-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div><h2 className="text-sm font-black text-navy-950">تثبيت النظام كتطبيق</h2><p className="mt-1 text-xs text-slate-500">تثبيت اختصار مستقل لسطح المكتب أو شاشة الهاتف.</p></div>
                  <InstallApp />
                </div>
              </div>
            ) : null}
          </section>
        </div>
      )}

      {canonical ? (
        <section className="mt-6 rounded-2xl border border-slate-200 bg-white p-4" data-testid="settings-pending-areas">
          <h2 className="text-sm font-black text-navy-950">إدارات متخصصة</h2>
          <p className="mt-1 text-xs text-slate-500">الشاشات الموحّدة المتاحة لحسابك تظهر أدناه بحسب منحك الفعلية؛ أما الشاشات الإدارية المتبقية فتُنقل تباعًا بصلاحياتها الخاصة، وما لم يُنقل بعد لا يظهر هنا.</p>
          <div className="mt-3 flex flex-wrap gap-2">
            {staffTab ? <Link href="/staff-access" className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-bold text-slate-700 hover:bg-slate-100">استوديو صلاحيات الطاقم والحوكمة</Link> : null}
            {session?.isOwner === true ? <Link href="/settings/patient-numbering" className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-bold text-slate-700 hover:bg-slate-100">ترقيم ملفات المرضى والأرشفة</Link> : null}
            {(session?.isOwner === true || (session?.capabilities ?? []).includes("clinical.laboratories.manage")) ? <Link href="/settings/laboratories" className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-bold text-slate-700 hover:bg-slate-100">دليل المختبرات</Link> : null}
            {(session?.isOwner === true || (session?.capabilities ?? []).includes("clinical.lab.view")) ? <Link href="/settings/lab-services" className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-bold text-slate-700 hover:bg-slate-100">دليل خدمات المختبر</Link> : null}
            {(session?.isOwner === true || (session?.capabilities ?? []).some((c) => c === "finance.cost-prices.view" || c === "finance.lab-prices.edit")) ? <Link href="/settings/lab-pricing" className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-bold text-slate-700 hover:bg-slate-100">تسعير المختبرات</Link> : null}
            {(session?.isOwner === true || (session?.capabilities ?? []).includes("inventory.references.view")) ? <Link href="/inventory/procurement/setup" className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-bold text-slate-700 hover:bg-slate-100">تهيئة المواد والمواقع</Link> : null}
            {(session?.isOwner === true || (session?.capabilities ?? []).includes("inventory.costs.view")) ? <Link href="/inventory/review" className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-bold text-slate-700 hover:bg-slate-100">مراجعة تقييم المخزون</Link> : null}
            {(session?.isOwner === true || (session?.capabilities ?? []).includes("staff.permissions.edit")) ? <Link href="/settings/ortho-privacy" className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-bold text-slate-700 hover:bg-slate-100">خصوصية وصلاحيات التقويم</Link> : null}
            {(session?.isOwner === true || (session?.capabilities ?? []).includes("finance.parties.manage")) ? <Link href="/finance/insurance/settings" className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-bold text-slate-700 hover:bg-slate-100">إعدادات شركات التأمين</Link> : null}
          </div>
        </section>
      ) : (
      <section className="mt-6 rounded-2xl border border-slate-200 bg-white p-4">
        <h2 className="text-sm font-black text-navy-950">إدارات متخصصة</h2>
        <p className="mt-1 text-xs text-slate-500">هذه وحدات مستقلة وليست مفاتيح عامة؛ بقيت في شاشاتها المتخصصة بدل تحويل الإعدادات إلى محرر قاعدة بيانات.</p>
        <div className="mt-3 flex flex-wrap gap-2">
          {SPECIALIZED_LINKS.map(([href, label]) => <Link key={href} href={href} className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-bold text-slate-700 hover:bg-slate-100">{label}</Link>)}
        </div>
      </section>
      )}

      {editor ? (
        <Modal labelledBy="setting-dialog-title" busy={saving} onClose={() => setEditor(null)}>
          <section className="my-auto max-h-[calc(100dvh-2rem)] w-full max-w-lg overflow-y-auto rounded-2xl bg-white p-5 shadow-2xl">
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="text-[11px] font-bold text-slate-400">{CATEGORY_LABEL[editor.definition.category]}</p>
                <h2 id="setting-dialog-title" className="mt-1 text-lg font-black text-navy-950">{editor.mode === "reset" ? `إعادة «${editor.definition.label}»` : editor.definition.label}</h2>
              </div>
              <button type="button" aria-label="إغلاق" disabled={saving} onClick={() => setEditor(null)} className="rounded-lg border border-slate-200 px-3 py-1.5 text-sm text-slate-600">×</button>
            </div>

            <p className="mt-2 text-xs text-slate-500">تعديل معلّق — لن يُطبّق حتى تأكيد الحفظ.</p>
            {error ? <p role="alert" className="mt-3 rounded-xl bg-red-50 p-3 text-sm text-red-800">{error}</p> : null}
            {editor.mode === "reset" ? (
              <div className="mt-4 rounded-xl bg-slate-50 p-3 text-sm">
                <p><span className="text-slate-500">القيمة الحالية:</span> <strong>{formatSettingValue(editor.definition, snapshot.values[editor.definition.key], snapshot.secrets[editor.definition.key])}</strong></p>
                <p className="mt-1"><span className="text-slate-500">بعد الإعادة:</span> <strong>{formatSettingValue(editor.definition, editor.definition.defaultValue)}</strong></p>
              </div>
            ) : (
              <div className="mt-4">
                <label className="text-xs font-bold text-slate-700">القيمة الجديدة</label>
                {editor.definition.key !== "display.voice_uri" ? <SettingInput definition={editor.definition} value={editor.draft} onChange={(draft) => setEditor((current) => current ? { ...current, draft, conflict: null } : current)} /> : null}
                {["display.voice_uri", "display.voice_rate", "display.voice_pause_ms"].includes(editor.definition.key) ? <DisplayVoicePreview values={{ ...snapshot.values, [editor.definition.key]: editor.draft }} onVoiceChange={editor.definition.key === "display.voice_uri" ? draft => setEditor(current => current ? { ...current, draft, conflict: null } : current) : undefined} /> : null}
                {editor.definition.unit ? <p className="mt-1 text-[11px] text-slate-400">الوحدة: {editor.definition.unit}</p> : null}
                {editorProblem ? <p role="alert" className="mt-2 text-xs font-bold text-red-700">{editorProblem}</p> : null}
              </div>
            )}

            {editor.definition.impact ? <div className="mt-4 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs leading-relaxed text-amber-900"><strong>قبل التأكيد:</strong> {editor.definition.impact}</div> : null}

            <div className="mt-4">
              <label htmlFor="setting-change-reason" className="text-xs font-bold text-slate-700">سبب التغيير {editor.definition.requiresReason ? <span className="text-red-600">(مطلوب)</span> : <span className="text-slate-400">(اختياري)</span>}</label>
              <textarea id="setting-change-reason" autoFocus={editor.mode === "reset"} rows={2} value={editor.reason} onChange={(event) => setEditor((current) => current ? { ...current, reason: event.target.value } : current)} className="mt-2 w-full rounded-xl border border-slate-300 px-3 py-2 text-sm outline-none focus:border-brand-blue" placeholder="لماذا نغيّر هذه السياسة؟" />
            </div>

            {editor.conflict ? (
              <div role="alert" className="mt-4 rounded-xl border border-red-200 bg-red-50 p-3 text-xs text-red-900">
                <p className="font-black">تعارض تعديل — لم نكتب فوق التغيير الأحدث.</p>
                <div className="mt-2 grid gap-2 break-words sm:grid-cols-2"><p>محاولتك: <strong>{formatSettingValue(editor.definition, editor.conflict.attempted, Boolean(editor.conflict.attempted))}</strong></p><p>القيمة الحالية: <strong>{formatSettingValue(editor.definition, editor.conflict.current, snapshot.secrets[editor.definition.key])}</strong></p></div>
                <div className="mt-3 flex gap-2"><button type="button" onClick={() => setEditor((current) => current ? { ...current, draft: current.conflict?.current ?? current.draft, conflict: null } : current)} className="rounded-lg border border-red-300 bg-white px-2.5 py-1.5 font-bold">تحميل القيمة الحالية</button><button type="button" onClick={() => setEditor(null)} className="rounded-lg px-2.5 py-1.5 font-bold text-red-800">إلغاء تعديلي</button></div>
              </div>
            ) : null}

            <div className="mt-5 flex items-center justify-end gap-2 border-t border-slate-100 pt-4">
              <button type="button" disabled={saving} onClick={() => setEditor(null)} className="rounded-xl border border-slate-300 px-4 py-2 text-sm font-bold text-slate-700">إلغاء</button>
              <button type="button" disabled={saving || (editor.mode === "edit" && Boolean(editorProblem)) || (editor.definition.requiresReason && !editor.reason.trim())}
                onClick={() => void submitEditor()} className="rounded-xl bg-navy-950 px-4 py-2 text-sm font-black text-white disabled:cursor-not-allowed disabled:opacity-50">
                {saving ? "جارٍ الحفظ…" : editor.mode === "reset" ? "تأكيد الإعادة" : "حفظ التغيير"}
              </button>
            </div>
          </section>
        </Modal>
      ) : null}
    </main>
  );
}
