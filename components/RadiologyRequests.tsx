"use client";

import { useEffect, useRef, useState } from "react";
import type { RadiologyRequest } from "@/lib/radiology-requests";
type SavedOrder = RadiologyRequest & { date: string };
import { friendlyDateLong } from "@/lib/reminders";

export function RadiologyRequests({ patientId }: { patientId: number }) {
  const url = "/api/patients/" + patientId + "/radiology";
  const [data, setData] = useState<{ canIssue: boolean; orders: SavedOrder[] } | null>(null);
  const [error, setError] = useState("");
  const [attempt, retry] = useState(0);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const request = useRef<{ key: string; center: string; study: string } | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    fetch(url, { cache: "no-store", signal: controller.signal }).then(async response => {
      if (!response.ok) throw new Error();
      const result = await response.json();
      if (!controller.signal.aborted) setData(result);
    }).catch(() => { if (!controller.signal.aborted) setError("تعذّر تحميل طلبات الأشعة."); });
    return () => controller.abort();
  }, [url, attempt]);

  async function save(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!data?.canIssue || pending.current) return;
    const form = new FormData(event.currentTarget);
    const center = String(form.get("center") ?? "").trim();
    const study = String(form.get("study") ?? "").trim();
    if (!center || !study) return setError("أدخل اسم المركز والفحص المطلوب.");
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      if (request.current?.center !== center || request.current.study !== study)
        request.current = { center, study, key: crypto.randomUUID() };
      const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ center, study, requestKey: request.current.key }) });
      if (!response.ok) return setError("تعذّر إصدار الطلب. راجع السجل ثم أعد المحاولة.");
      const saved: SavedOrder = await response.json();
      setData({ ...data, orders: [saved, ...data.orders.filter(row => row.id !== saved.id)] });
      request.current = null;
      setEditing(false);
    } catch { setError("لم يتأكد الحفظ. أعد المحاولة بالبيانات نفسها."); }
    finally { pending.current = false; setBusy(false); }
  }

  return (
    <section aria-label="طلبات الأشعة" className="mb-4 space-y-3 rounded-2xl border border-slate-200 bg-white p-4 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-extrabold text-navy-900">طلبات الأشعة</h3>
        {data?.canIssue && !editing && <button type="button" className="btn-primary" onClick={() => setEditing(true)}>طلب أشعة جديد</button>}
      </div>
      {editing && <form className="space-y-3" onSubmit={save}>
        <label className="block font-bold">مركز الأشعة<input name="center" required maxLength={120} disabled={busy} className="input mt-1 w-full" /></label>
        <label className="block font-bold">الفحص المطلوب<textarea name="study" required maxLength={500} rows={3} disabled={busy} className="input mt-1 w-full" /></label>
        <div className="flex gap-2">
          <button type="submit" disabled={busy} className="btn-primary">{busy ? "جارٍ الحفظ…" : "إصدار طلب الأشعة"}</button>
          <button type="button" disabled={busy} className="btn-secondary" onClick={() => { setEditing(false); request.current = null; setError(""); }}>إلغاء</button>
        </div>
      </form>}
      {error && <div role="alert" className="text-red-700">{error} {!data && <button type="button" onClick={() => { setError(""); retry(v => v + 1); }}>إعادة المحاولة</button>}</div>}
      {!data && !error && <p>جارٍ التحميل…</p>}
      {data?.orders.length === 0 && <p className="text-slate-600">لا توجد طلبات أشعة محفوظة.</p>}
      {data?.orders.map(row => <article key={row.id} className="space-y-1 break-words border-t border-slate-100 pt-3">
        <p className="font-bold">{row.center} · {friendlyDateLong(row.date)}</p>
        <p className="whitespace-pre-wrap">{row.study}</p>
        <p className="text-slate-600">الطبيب المعالج · {row.doctorName}</p>
        <a className="font-bold text-sky-700 underline" target="_blank" rel="noopener noreferrer" href={"/print/radiology/" + row.id}>فتح طلب الأشعة للطباعة رقم {row.id}</a>
      </article>)}
    </section>
  );
}
