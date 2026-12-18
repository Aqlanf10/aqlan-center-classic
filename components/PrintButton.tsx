"use client";

import { useEffect, useRef, useState } from "react";

/**
 * زر الطباعة — ويسجّل الطبعة قبل أن يطبع.
 *
 * والترتيب مقصود: يُسجَّل أولًا فيُعرف إن كانت إعادة، فتظهر العلامة **على الورقة
 * الخارجة** لا على التي بعدها. ولو سُجّل بعد الطباعة لخرجت النسخة الثانية نظيفة
 * وظهرت العلامة على الثالثة — وهي بالضبط الحالة التي جاءت العلامة لتغطيتها.
 *
 * ينتظر زر السند تأكيد تسجيل محاولة الطباعة قبل فتح حوار المتصفح.
 */
export function PrintButton({ docType, docId }: {
  docType?: "receipt" | "invoice" | "voucher" | "statement" | "prescription" | "radiology";
  docId?: string | number;
} = {}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef(false);
  const button = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    delete document.documentElement.dataset.reprint;
    if (docType !== "receipt" && docType !== "radiology") return;
    const disarm = () => { delete document.documentElement.dataset.registeredReceipt; };
    const shortcut = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "p") {
        event.preventDefault();
        if (!event.repeat) button.current?.click();
      }
    };
    disarm();
    window.addEventListener("afterprint", disarm);
    window.addEventListener("keydown", shortcut);
    return () => {
      window.removeEventListener("afterprint", disarm);
      window.removeEventListener("keydown", shortcut);
      disarm();
      delete document.documentElement.dataset.reprint;
    };
  }, [docType, docId]);

  const print = async () => {
    if (pending.current) return;
    pending.current = true;
    if (docType === "receipt") delete document.documentElement.dataset.registeredReceipt;
    setError("");
    setBusy(true);
    try {
      if (docType && docId !== undefined) {
        const response = await fetch("/api/print-log", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ docType, docId }),
        });
        const payload = await response.json().catch(() => null);
        if ((docType === "receipt" || docType === "radiology") && (!response.ok || typeof payload?.reprint !== "boolean" || !Number.isSafeInteger(payload.previous))) throw new Error("print_registration_failed");
        if (payload?.reprint) {
          // تُكشف العلامة في الصفحة نفسها، ثم يُنتظر إطار رسم واحد لتخرج معها.
          document.documentElement.dataset.reprint = "true";
          await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
        }
      }
      if (docType === "receipt") document.documentElement.dataset.registeredReceipt = "true";
      window.print();
    } catch {
      delete document.documentElement.dataset.registeredReceipt;
      if (docType === "receipt") setError("تعذّر تأكيد تسجيل طباعة السند. تحقّق من الاتصال ثم أعد المحاولة.");
      else if (docType === "radiology") setError("تعذّر تسجيل طباعة طلب الأشعة. أعد المحاولة.");
      else window.print();
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };

  return (
    <div className="print-actions">
      <button ref={button} type="button" onClick={() => void print()} disabled={busy}>
        {busy ? "…" : "اطبع"}
      </button>
      {error && <p role="alert">{error}</p>}
    </div>
  );
}

/**
 * علامة «نسخة معاد طباعتها».
 *
 * تُصيَّر دائمًا وتظهر بشرطين: أن يقول الخادم إن المستند طُبع من قبل، أو أن يكشفها
 * زرّ الطباعة عند إعادة. وهي مائلة عبر الورقة كلها لا في زاوية: من ينظر إلى السند
 * بسرعة يجب أن يراها بلا أن يبحث عنها.
 */
export function ReprintMark({ printed = false }: { printed?: boolean }) {
  return (
    <div className={`reprint-mark${printed ? " reprint-mark-on" : ""}`} aria-hidden>
      نسخة معاد طباعتها
    </div>
  );
}
