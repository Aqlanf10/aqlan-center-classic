"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { ArrowRight, CheckCircle2, KeyRound, ShieldAlert, ShieldCheck } from "lucide-react";
import { PageHeader } from "@/components/PageHeader";
import { useSessionActions } from "@/components/SessionProvider";
import { OwnerSelfClinicianBindingCard } from "@/components/settings/OwnerSelfClinicianBindingCard";

interface OwnerSetupStatusPayload {
  entryMode: "legacy" | "canonical";
  ownerBound: boolean;
  currentUserIsOwner: boolean;
  currentUserEligible: boolean;
  hasPendingChallengeForCurrentUser: boolean;
  pendingChallengeExpiresAt: string | null;
  environmentLabel: string;
  ownerSummary: {
    username: string | null;
    bindingVersion: string;
    verifiedBy: string | null;
  } | null;
}

export default function OwnerSetupPage() {
  const { session, setSession } = useSessionActions();
  const [status, setStatus] = useState<OwnerSetupStatusPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [completedMessage, setCompletedMessage] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const response = await fetch("/api/settings/owner-setup", { cache: "no-store" });
      const payload = await response.json().catch(() => null);
      if (!response.ok) {
        throw new Error(payload?.message ?? "تعذّر تحميل حالة إعداد حساب المالك.");
      }
      setStatus(payload as OwnerSetupStatusPayload);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "تعذّر تحميل حالة إعداد حساب المالك.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!completedMessage) {
      void load();
    }
  }, [load, completedMessage]);

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (busy || !token.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const response = await fetch("/api/settings/owner-setup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: token.trim() }),
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok) {
        setError(payload?.message ?? "تعذّر إتمام إعداد حساب المالك.");
        return;
      }
      setToken("");
      setCompletedMessage(
        payload?.message
          ?? "تم ربط حسابك الحالي بصفته «المالك» بنجاح دون إنشاء حساب مكرر أو تغيير كلمة المرور. سجّل الدخول من جديد لتفعيل صفة «المالك».",
      );
    } catch {
      setError("تعذّر الاتصال بالخادم.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="mx-auto max-w-3xl space-y-6 px-4 py-6 sm:px-6" dir="rtl" data-testid="owner-setup-page">
      <Link href="/settings" className="inline-flex items-center gap-1.5 text-sm font-medium text-slate-600 hover:text-slate-900">
        <ArrowRight className="h-4 w-4" />
        العودة إلى الإعدادات
      </Link>

      <PageHeader
        title="إعداد حساب المالك"
        subtitle="ربط الحساب الإداري المحدّد بملكية النظام عبر اعتماد صريح ومؤقت من المشغّل المخوّل للبيئة الحالية."
      />

      {completedMessage ? (
        <section className="space-y-4 rounded-2xl border border-emerald-200 bg-emerald-50 p-6" role="status">
          <div className="flex items-start gap-3">
            <CheckCircle2 className="mt-0.5 h-6 w-6 shrink-0 text-emerald-700" />
            <div className="space-y-2">
              <h2 className="text-base font-black text-emerald-950">اكتمل ربط حساب المالك</h2>
              <p className="text-sm leading-relaxed text-emerald-900">{completedMessage}</p>
              <p className="text-xs text-emerald-800">
                لم يُنشأ أي حساب جديد، ولم تتغيّر كلمة المرور، ولم تُفعّل سلسلة 7000 تلقائيًا أو يتغيّر أي رقم مريض قائم.
              </p>
            </div>
          </div>
          <a
            href="/login"
            onClick={() => setSession(null)}
            className="inline-flex min-h-11 items-center rounded-xl bg-navy-900 px-5 py-2.5 text-sm font-bold text-white hover:bg-navy-800"
          >
            تسجيل الدخول من جديد
          </a>
        </section>
      ) : null}

      {!completedMessage && error ? (
        <div role="alert" className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm font-semibold text-red-800">
          {error}
        </div>
      ) : null}

      {!completedMessage && loading ? (
        <section aria-busy="true" className="rounded-2xl border border-slate-200 bg-white p-8 text-center text-sm text-slate-500">
          جارٍ التحقق من حالة ربط المالك…
        </section>
      ) : null}

      {!completedMessage && !loading && status ? (
        <div className="space-y-5">
          <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-xs">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 pb-4">
              <div>
                <p className="text-xs font-bold text-slate-500">الحساب الحالي</p>
                <p className="mt-1 text-base font-black text-navy-950">
                  {session?.displayName || session?.username || "—"}
                  {session?.username ? (
                    <span dir="ltr" className="mr-2 font-mono text-xs font-semibold text-slate-500">
                      @{session.username}
                    </span>
                  ) : null}
                </p>
              </div>
              <span
                className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-black ${
                  status.currentUserIsOwner
                    ? "bg-amber-100 text-amber-900"
                    : "bg-slate-100 text-slate-700"
                }`}
              >
                {status.currentUserIsOwner ? "المالك" : "مدير (غير مربوط بالملكية)"}
              </span>
            </div>

            <dl className="mt-4 grid gap-3 text-xs sm:grid-cols-2">
              <div className="rounded-xl bg-slate-50 p-3">
                <dt className="font-bold text-slate-500">البيئة المستهدفة</dt>
                <dd dir="ltr" className="mt-1 font-mono text-[11px] font-semibold text-slate-800 break-all">
                  {status.environmentLabel}
                </dd>
              </div>
              <div className="rounded-xl bg-slate-50 p-3">
                <dt className="font-bold text-slate-500">حالة ربط المالك</dt>
                <dd className="mt-1 font-bold text-slate-900">
                  {status.ownerBound
                    ? status.currentUserIsOwner
                      ? "هذا الحساب هو المالك الموثّق"
                      : "مربوط بحساب مالك آخر"
                    : "غير مربوط بعد"}
                </dd>
              </div>
            </dl>
          </section>

          {status.currentUserIsOwner ? (
            <>
              <section className="space-y-3 rounded-2xl border border-emerald-200 bg-emerald-50/70 p-5">
                <div className="flex items-center gap-2 text-emerald-950">
                  <ShieldCheck className="h-5 w-5 text-emerald-700" />
                  <h2 className="text-sm font-black">حسابك مربوط بصفته «المالك» بالفعل</h2>
                </div>
                <p className="text-xs leading-relaxed text-emerald-900">
                  يمكنك الآن إدارة ترقيم ملفات المرضى والأرشفة وصلاحيات الطاقم وربط ملفك المهني كطبيب معالج مباشرة.
                </p>
                <div className="flex flex-wrap gap-2 pt-1">
                  <Link
                    href="/settings/patient-numbering"
                    className="inline-flex min-h-11 items-center rounded-xl bg-navy-900 px-4 py-2 text-xs font-bold text-white hover:bg-navy-800"
                  >
                    فتح ترقيم ملفات المرضى والأرشفة
                  </Link>
                  <Link
                    href="/settings/users"
                    className="inline-flex min-h-11 items-center rounded-xl border border-slate-300 bg-white px-4 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50"
                  >
                    الطاقم والصلاحيات
                  </Link>
                  <Link
                    href="/hr"
                    className="inline-flex min-h-11 items-center rounded-xl border border-slate-300 bg-white px-4 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50"
                  >
                    الموارد البشرية وسلة محذوفات المالك
                  </Link>
                </div>
              </section>

              <OwnerSelfClinicianBindingCard />
            </>
          ) : status.ownerBound ? (
            <section className="space-y-2 rounded-2xl border border-amber-200 bg-amber-50 p-5" role="note">
              <div className="flex items-center gap-2 text-amber-950">
                <ShieldAlert className="h-5 w-5 text-amber-700" />
                <h2 className="text-sm font-black">لا يمكن ربط هذا الحساب بالملكية</h2>
              </div>
              <p className="text-xs leading-relaxed text-amber-900">
                يوجد مالك موثّق مسبقًا لهذه البيئة{status.ownerSummary?.username ? ` (@${status.ownerSummary.username})` : ""}. لا يستطيع المدير العادي منح نفسه صفة المالك أو سحبها من المالك القائم.
              </p>
            </section>
          ) : status.entryMode === "canonical" ? (
            <section className="space-y-2 rounded-2xl border border-slate-200 bg-slate-50 p-5">
              <h2 className="text-sm font-black text-navy-950">الهوية الموحّدة مختومة</h2>
              <p className="text-xs leading-relaxed text-slate-600">
                في وضع الهوية الموحّدة المختوم تُدار مرجعية المالك من سجلّ التحكّم الخادمي المعتمد فقط.
              </p>
            </section>
          ) : status.currentUserEligible ? (
            <form onSubmit={handleSubmit} className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-xs">
              <div className="flex items-center gap-2 border-b border-slate-100 pb-3">
                <KeyRound className="h-5 w-5 text-brand-blue" />
                <h2 className="text-sm font-black text-navy-950">تفعيل ربط المالك لهذا الحساب</h2>
              </div>

              <p className="text-xs leading-relaxed text-slate-600">
                أدخل رمز «إعداد حساب المالك» القصير الصلاحية والمخصّص لهذا الحساب وهذه البيئة فقط. لن يُقبل رمز الإعداد الأول (<code dir="ltr">SETUP_TOKEN</code>)، ولن يتم تغيير كلمة مرورك أو إنشاء حساب مكرر.
              </p>

              {status.hasPendingChallengeForCurrentUser && status.pendingChallengeExpiresAt ? (
                <p className="rounded-xl border border-blue-200 bg-blue-50 px-3 py-2 text-xs font-semibold text-blue-900">
                  يوجد اعتماد نشط معلّق لهذا الحساب حتى{" "}
                  <span dir="ltr" className="font-mono">
                    {status.pendingChallengeExpiresAt}
                  </span>
                  .
                </p>
              ) : null}

              <div>
                <label htmlFor="owner-setup-token" className="block text-xs font-bold text-slate-700">
                  رمز إعداد حساب المالك (لمرة واحدة)
                </label>
                <input
                  id="owner-setup-token"
                  type="password"
                  autoComplete="one-time-code"
                  dir="ltr"
                  value={token}
                  onChange={(e) => setToken(e.target.value)}
                  disabled={busy}
                  required
                  minLength={16}
                  maxLength={256}
                  placeholder="own_••••••••••••••••"
                  className="mt-1.5 w-full rounded-xl border border-slate-300 px-3 py-2.5 font-mono text-sm outline-none focus:border-brand-blue focus:ring-2 focus:ring-brand-blue/10"
                />
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                <span className="text-[11px] text-slate-500">
                  يُستهلك الرمز فور نجاح الربط ويُلزم إعادة تسجيل الدخول.
                </span>
                <button
                  type="submit"
                  disabled={busy || token.trim().length < 16}
                  className="min-h-11 rounded-xl bg-navy-900 px-5 py-2 text-xs font-black text-white transition hover:bg-navy-800 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {busy ? "جارٍ الاعتماد والربط…" : "اعتماد وربط هذا الحساب كمالك"}
                </button>
              </div>
            </form>
          ) : null}
        </div>
      ) : null}
    </main>
  );
}
