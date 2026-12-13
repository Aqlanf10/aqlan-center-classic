"use client";
import Link from "next/link";
import { ArrowRight, ShieldCheck } from "lucide-react";
import { PageHeader } from "@/components/PageHeader";
import { useCallback, useEffect, useRef, useState } from "react";
import { readNumberingPreview } from "@/lib/patient-numbering-read-model";
import { useSession } from "@/components/SessionProvider";
import { parseNumberingFloor, validSeriesPrefix, formatSeriesNumber, numberingReason, type NumberingPreview } from "@/lib/patient-numbering";
import { StudioNumberingHandoffPanel } from "@/components/settings/StudioNumberingHandoffPanel";

export default function PatientNumberingPage() {
  const session = useSession();
  if (!session?.isOwner) return <p role="alert">لا توجد صلاحية لإعداد ترقيم الملفات.</p>;
  return <PatientNumberingWorkspace key={JSON.stringify([session.username, session.role, session.permissions ?? null])} />;
}

function PatientNumberingWorkspace() {
  const [preview, setPreview] = useState<NumberingPreview | null>(null), [floor, setFloor] = useState("");
  const [prefix, setPrefix] = useState("P");
  const [reason, setReason] = useState(""), [busy, setBusy] = useState(false), [error, setError] = useState(""), [success, setSuccess] = useState("");
  const generation = useRef(0), saving = useRef(false);
  const load = useCallback(async () => {
    if (saving.current) return;
    const token = ++generation.current; setBusy(true);setError("");setPreview(null);
    try {
      const response=await fetch("/api/settings/patient-numbering", {cache:"no-store"}); const data=await response.json();
      if (token !== generation.current) return;
      if (!response.ok) throw new Error(data.message || "تعذّر تحميل المعاينة.");
      const accepted=readNumberingPreview(data);
      if(!accepted)throw new Error("تعذّر التحقق من معاينة الترقيم؛ أعد التحميل.");
      setPreview(accepted); setFloor(accepted.minimumNext);setPrefix(accepted.prefix ?? "P");
    } catch (cause) {if (token===generation.current) setError(cause instanceof Error ? cause.message : "تعذّر تحميل المعاينة.");}
    finally {if (token===generation.current) setBusy(false);}
  }, []);
  useEffect(()=>{const counter=generation; void load(); return ()=>{counter.current++;};},[load]);
  const parsedFloor=parseNumberingFloor(floor, prefix);
  const sameSeries = prefix === (preview?.prefix ?? "P");
  const current = preview?.nextNumber?.split("-")[1];
  const proposed = validSeriesPrefix(prefix) && parsedFloor ? formatSeriesNumber(prefix,
    sameSeries && current && BigInt(current)>BigInt(parsedFloor) ? current : parsedFloor) : null;
  async function save(event: React.FormEvent) {
    event.preventDefault(); if (saving.current || !preview || !validSeriesPrefix(prefix) || !parsedFloor || !numberingReason(reason)) return;
    saving.current=true;setBusy(true);setError("");setSuccess("");const token=generation.current;
    try {
      const response=await fetch("/api/settings/patient-numbering",{method:"PATCH",headers:{"Content-Type":"application/json"},body:JSON.stringify({prefix,minimumNext:parsedFloor,expectedVersion:preview.version,expectedNextNumber:preview.nextNumber,reason})});
      const data=await response.json(); if(token!==generation.current)return;
      if(!response.ok){if(data.code==="stale")setPreview(null);throw new Error(data.message || "تعذّر حفظ الإعداد.");}
      const accepted=readNumberingPreview(data);
      if(!accepted || (accepted.prefix ?? "P") !== prefix || accepted.minimumNext !== parsedFloor || BigInt(accepted.version) !== BigInt(preview.version)+1n){setPreview(null);throw new Error("لم يتأكد حفظ الإعداد؛ حدّث المعاينة قبل إعادة المحاولة.");}
      setPreview(accepted);setFloor(accepted.minimumNext);setPrefix(accepted.prefix ?? "P");setReason("");setSuccess("حُفظ الحد الأدنى للملفات الجديدة فقط؛ لم يتغيّر أي رقم قائم.");
    }catch(cause){if(token===generation.current)setError(cause instanceof Error ? cause.message : "لم يتأكد الحفظ؛ حدّث المعاينة قبل إعادة المحاولة.");}
    finally {if(token===generation.current){saving.current=false;setBusy(false);}}
  }
  return <main className="mx-auto max-w-4xl space-y-6 px-4 py-6 sm:px-6" dir="rtl">
    <Link href="/settings" className="inline-flex items-center gap-1.5 text-sm font-medium text-slate-600 hover:text-slate-900"><ArrowRight className="h-4 w-4" />العودة إلى الإعدادات</Link>
    <PageHeader title="ترقيم ملفات المرضى والأرشفة" subtitle="ضبط البادئة ورقم البداية للملفات الجديدة مع حفظ الأرقام التاريخية." />
    <p>يبدأ الترقيم من <b dir="ltr">P-07000</b> أو أعلى رقم متاح بعد العداد والأرقام المستخدمة سابقًا. لا يعيد هذا الإعداد ترقيم المرضى السابقين، ولا يُرجع العداد للخلف.</p>
    <StudioNumberingHandoffPanel onReleased={() => void load()} />
    {error && <p role="alert" className="text-red-700">{error}</p>}{success && <p role="status" className="text-emerald-700">{success}</p>}
    {busy && !preview && <p role="status">جارٍ تحميل المعاينة…</p>}
    {preview && <>
      <section className="rounded-xl border border-slate-200 bg-white p-6">
        <h2 className="mb-4 flex items-center gap-2 border-b border-slate-100 pb-4 font-semibold text-slate-900"><ShieldCheck className="h-5 w-5 text-emerald-600" />الحالة الحالية للعداد المحمي</h2>
        <dl className="grid grid-cols-1 gap-4 sm:grid-cols-3">
          {[
            ["البادئة المعتمدة", preview.prefix ?? "P"],
            ["الحد الأدنى الحالي", preview.minimumNext],
            ["قيمة العداد الحالية", preview.sequenceValue + (preview.sequenceCalled ? " (مستخدم)" : " (لم يُستخدم)")],
            ["أعلى رقم ملف قائم", preview.maximumCurrent],
            ["أعلى رقم محفوظ من الاستخدام السابق", preview.maximumRetired],
            ["الرقم التالي للإصدار", preview.nextNumber ?? "العداد ممتلئ"],
          ].map(([label, value]) => <div key={label} className="rounded-lg border border-slate-200 p-3">
            <dt className="text-xs text-slate-500">{label}</dt>
            <dd className="mt-1 font-mono text-lg font-semibold tabular-nums" dir="ltr">{value}</dd>
          </div>)}
        </dl>
      </section>
      {preview.nextNumber !== "P-07000" && <p className="rounded-lg bg-amber-50 p-3">الرقم 7000 ليس نقطة البدء المتاحة الآن. سيكون الرقم التالي <b dir="ltr">{preview.nextNumber ?? "غير متاح: العداد ممتلئ"}</b>؛ لا تُحذف الأرقام السابقة ولا تُستبدل.</p>}
      <form onSubmit={save} className="space-y-4 rounded-xl border p-4">
        <label className="block">بادئة السلسلة<input className="input mt-1 block w-full" dir="ltr" value={prefix} onChange={e=>setPrefix(e.target.value.toUpperCase())} maxLength={8} pattern="[A-Z]{1,8}" disabled={busy} required /></label>
        <label className="block">حد أدنى جديد (زيادة فقط)<input className="input mt-1 block w-full" dir="ltr" inputMode="numeric" value={floor} onChange={e=>setFloor(e.target.value)} maxLength={19} disabled={busy || (sameSeries && preview.exhausted)} required /></label>
        <p>بعد الحفظ، أول رقم متاح: <b dir="ltr">{proposed ?? "أدخل رقمًا صحيحًا"}</b>. المعاينة ليست حجزًا؛ إذا أُنشئ ملف آخر يلزم تحديثها.</p>
        <label className="block">سبب التغيير<textarea className="input mt-1 block w-full" value={reason} onChange={e=>setReason(e.target.value)} minLength={3} maxLength={300} disabled={busy || (sameSeries && preview.exhausted)} required /></label>
        <button className="btn btn-primary min-h-11" disabled={busy || (sameSeries && preview.exhausted) || !parsedFloor || !validSeriesPrefix(prefix) || (sameSeries && BigInt(parsedFloor)<=BigInt(preview.minimumNext)) || !numberingReason(reason)}>{busy ? "جارٍ الحفظ…" : "حفظ الحد الأدنى الجديد"}</button>
      </form>
    </>}
    <button type="button" className="btn btn-secondary min-h-11" disabled={busy} onClick={load}>تحديث المعاينة</button>
  </main>;
}
