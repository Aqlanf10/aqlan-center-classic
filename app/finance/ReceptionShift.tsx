"use client";

import { useEffect, useState, type FormEvent } from "react";
import { CURRENCIES, CURRENCY_LABEL } from "@/lib/money";

export function ReceptionShift() {
  const [shift, setShift] = useState<number | null>();
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [version, setVersion] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/shifts", { cache: "no-store", signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error();
        const state = await response.json();
        if (!controller.signal.aborted) setShift(state.open?.id ?? null);
      })
      .catch(() => {
        if (!controller.signal.aborted) setMessage("تعذّر التحقق من حالة الوردية.");
      });
    return () => controller.abort();
  }, [version]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || shift === undefined) return;
    const values = new FormData(event.currentTarget);
    const amounts = Object.fromEntries(CURRENCIES.map((currency) => [currency, values.get(currency)]));
    setBusy(true);
    try {
      const response = await fetch("/api/shifts", {
        method: shift ? "PATCH" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          shift ? { id: shift, counted: amounts, differenceReason: values.get("reason") } : { opening: amounts },
        ),
      });
      const data = await response.json();
      if (!response.ok) {
        setMessage(data.message ?? "تعذّر تنفيذ العملية.");
        return;
      }
      setShift(shift ? null : data.id);
      setMessage(shift ? "أُغلقت الوردية." : "فُتحت الوردية.");
    } catch {
      setShift(undefined);
      setMessage("تعذّر تأكيد النتيجة. تحقّق من حالة الوردية.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main dir="rtl" className="mx-auto max-w-xl space-y-4 p-6">
      <header className="flex items-center justify-between gap-4 border-b border-slate-200 pb-4">
        <h1 className="text-xl font-bold text-slate-900">وردية الاستقبال</h1>
        <a href="/patients" className="whitespace-nowrap shrink-0 text-sm font-bold text-slate-700 underline hover:text-slate-900">
          اختيار مريض للتحصيل
        </a>
      </header>

      {shift === undefined ? (
        <button
          type="button"
          onClick={() => setVersion((v) => v + 1)}
          className="min-h-10 whitespace-nowrap rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-bold text-slate-800 hover:bg-slate-50"
        >
          تحديث حالة الوردية
        </button>
      ) : (
        <form key={shift ?? "new"} onSubmit={submit} className="space-y-4 rounded-xl border border-slate-200 bg-white p-5">
          <h2 className="text-base font-bold text-slate-900">
            {shift ? `المبلغ المعدود عند الإغلاق (وردية #${shift})` : "الرصيد الافتتاحي للوردية"}
          </h2>
          <div className="space-y-3">
            {CURRENCIES.map((currency) => (
              <label key={currency} className="flex items-center justify-between gap-3 text-sm font-medium text-slate-700">
                <span>
                  {CURRENCY_LABEL[currency]} ({currency})
                </span>
                <input
                  name={currency}
                  inputMode="decimal"
                  defaultValue="0"
                  required
                  className="min-h-10 w-40 rounded-lg border border-slate-300 px-3 py-1.5 text-left font-mono tabular-nums"
                />
              </label>
            ))}
          </div>
          {shift ? (
            <label className="block text-sm font-medium text-slate-700">
              <span className="mb-1 block">سبب فرق الجرد إن وجد</span>
              <input
                name="reason"
                maxLength={300}
                className="min-h-10 w-full rounded-lg border border-slate-300 px-3 py-1.5 text-sm"
              />
            </label>
          ) : null}
          <button
            type="submit"
            disabled={busy}
            className="min-h-10 whitespace-nowrap rounded-lg bg-slate-900 px-4 py-2 text-sm font-bold text-white hover:bg-slate-800 disabled:opacity-50"
          >
            {shift ? "إقفال الوردية" : "فتح الوردية"}
          </button>
        </form>
      )}
      {message ? (
        <p role="status" className="text-sm font-bold text-slate-800">
          {message}
        </p>
      ) : null}
    </main>
  );
}
