"use client";

import { deviceArchiveChunkEnd, splitDeviceArchive } from "@/lib/restore/device-archive-container";
import { useEffect, useRef, useState } from "react";

const endpoint = "/api/settings/backup/device-restore";
type Status = {
  available?: boolean;
  bytes?: number;
  legacyBytes?: number;
  maxBytes?: number;
  acceptsSignedProof?: boolean;
  chunkBytes?: number;
  id?: string;
  phase?: "idle" | "uploading" | "restoring" | "complete" | "failed";
  received?: number;
  tablesCount?: number;
  documentsVerified?: number;
  reason?: string;
  message?: string;
};

async function getStatus(response: Response): Promise<Status> {
  const body: Status = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.message ?? "تعذّر الاتصال بخدمة الاستعادة.");
  return body;
}

function requestAction(action: string, data: Record<string, unknown>): Promise<Status> {
  return fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json", "X-Aqlan-Restore-Action": action }, body: JSON.stringify(data) }).then(getStatus);
}

export function DeviceBackupRestorePanel() {
  const [status, setStatus] = useState<Status | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState("");
  const input = useRef<HTMLInputElement>(null);

  async function refresh() {
    const response = await fetch(endpoint, { cache: "no-store" });
    if ([401, 403].includes(response.status)) { setStatus(null); return; }
    const next = await getStatus(response);
    setStatus(next);
  }

  useEffect(() => {
    let live = true;
    const check = async () => {
      try {
        const response = await fetch(endpoint, { cache: "no-store" });
        if ([401, 403].includes(response.status)) { if (live) setStatus(null); return; }
        const next = await getStatus(response);
        if (live) setStatus(next);
      } catch { /* Aside from a user action, don't interrupt the existing backup screen. */ }
    };
    void check();
    const timer = status?.phase === "restoring" ? setInterval(() => void check(), 4000) : undefined;
    return () => { live = false; clearInterval(timer); };
  }, [status?.phase]);

  async function upload() {
    if (!file || !status?.chunkBytes || !confirmed || busy) return;
    const chunkBytes = status.chunkBytes;
    setBusy(true); setError("");
    try {
      const { archive, proof } = await splitDeviceArchive(file);
      if (!status.maxBytes || archive.size < 1 || archive.size > status.maxBytes) {
        throw new Error("حجم ملف النسخة يتجاوز الحد المسموح.");
      }
      if (!proof && archive.size !== status.legacyBytes) {
        throw new Error("اختر ملفًا موقّعًا من مصدر النسخة، أو نسخة قديمة معتمدة مسبقًا.");
      }
      const started = await requestAction("start", { bytes: archive.size, ...(proof ? { proof } : {}) });
      if (!started.id) throw new Error("لم يبدأ رفع النسخة.");
      let offset = started.received ?? 0;
      setProgress(offset); setStatus({ ...status, ...started });
      while (offset < archive.size) {
        const end = deviceArchiveChunkEnd(archive, offset, chunkBytes);
        const response = await fetch(endpoint, {
          method: "POST", headers: {
            "Content-Type": "application/octet-stream", "X-Aqlan-Restore-Action": "chunk",
            "X-Aqlan-Restore-Id": started.id, "X-Aqlan-Restore-Offset": String(offset),
          },
          body: archive.slice(offset, end),
        }).then(getStatus);
        if (response.received !== end) throw new Error("تعذّر التحقق من تقدّم الرفع.");
        offset = end; setProgress(offset);
      }
      setStatus({ ...status, ...started, received: offset });
      setConfirmed(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : "انقطع الرفع. اختر الملف نفسه للمتابعة.");
      await refresh().catch(() => {});
    } finally { setBusy(false); setProgress(null); }
  }

  async function finish(action: "apply" | "cancel") {
    if (!status?.id || busy || (action === "apply" && !confirmed)) return;
    setBusy(true); setError("");
    try {
      const pending = requestAction(action, { id: status.id, confirm: "isolated-restore" });
      if (action === "apply") setStatus({ ...status, phase: "restoring" });
      const next = await pending;
      setStatus({ ...status, ...next });
      setConfirmed(false); setFile(null);
      if (input.current) input.current.value = "";
      if (action === "cancel") await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "لم تصل النتيجة. حدّث الصفحة للتحقق من حالة الاستعادة.");
      await refresh().catch(() => {});
    } finally { setBusy(false); }
  }

  if (!status) return null;
  const completeUpload = status.phase === "uploading" && status.received === status.bytes;
  const canUpload = status.phase === "idle" || (status.phase === "uploading" && !completeUpload);
  return (
    <section className="mb-4 space-y-3 rounded-2xl border border-slate-200 bg-white p-4">
      <h2 className="text-sm font-black text-navy-950">استعادة من ملف جهازك</h2>
      <p className="text-sm text-slate-700">للمالك فقط. تستعيد النسخة في قاعدة ومجلد معزولين، دون استبدال بيانات البرنامج أو نقل حق إصدار أرقام الملفات.</p>
      {!status.available ? <p className="text-sm text-amber-800">غير متاحة الآن: يلزم تجهيز وجهة معزولة واعتماد بصمة النسخة قبل رفعها.</p> : null}
      {status.available && canUpload ? <>
        <label className="block space-y-1 text-sm">
          <span>النسخة الموحّدة (البيانات والأشعّة)</span>
          {status.acceptsSignedProof ? <span className="block text-slate-600">
            اختر ملف aqlanrestore الموقّع من مصدر موثوق، دون تقييد بتاريخ النسخة. تقبل ملفات tar.gz القديمة المعتمدة مسبقًا فقط.
          </span> : null}
          <input ref={input} className="block w-full min-w-0" type="file" accept={status.acceptsSignedProof ? ".aqlanrestore,.tar.gz" : ".tar.gz"} disabled={busy}
            onChange={(e) => { setFile(e.target.files?.[0] ?? null); setConfirmed(false); setError(""); }} />
        </label>
        <label className="flex gap-2 text-sm"><input type="checkbox" disabled={busy} checked={confirmed}
          onChange={(e) => setConfirmed(e.target.checked)} /> أوافق على رفع النسخة المعتمدة إلى بيئة البروفة الخاصة.</label>
        <button type="button" disabled={!file || !confirmed || busy} onClick={() => void upload()}
          className="rounded-xl bg-navy-950 px-4 py-2 text-sm text-white disabled:opacity-50">رفع النسخة</button>
      </> : null}
      {progress !== null && status.bytes ? <div aria-live="polite" className="text-sm">
        جارٍ الرفع: {Math.floor(100 * progress / status.bytes)}%
        <progress className="block w-full" value={progress} max={status.bytes} />
      </div> : null}
      {completeUpload ? <>
        <p className="text-sm">اكتمل الرفع. عند البدء يفحص البرنامج البصمة والمرفقات قبل كتابة البيانات.</p>
        <label className="flex gap-2 text-sm"><input type="checkbox" disabled={busy} checked={confirmed}
          onChange={(e) => setConfirmed(e.target.checked)} /> أؤكد الاستعادة على الهدف المعزول فقط.</label>
        <button type="button" disabled={!confirmed || busy} onClick={() => void finish("apply")}
          className="rounded-xl bg-navy-950 px-4 py-2 text-sm text-white disabled:opacity-50">ابدأ الاستعادة المعزولة</button>
      </> : null}
      {status.phase === "uploading" ? <button type="button" disabled={busy} onClick={() => void finish("cancel")}
        className="rounded-xl border border-slate-300 px-4 py-2 text-sm disabled:opacity-50">إلغاء الرفع</button> : null}
      {status.phase === "restoring" ? <p role="status" className="text-sm">جارٍ فحص النسخة واستعادتها على الهدف المعزول. يمكنك الرجوع لهذه الصفحة لمتابعة النتيجة.</p> : null}
      {status.phase === "complete" ? <p role="status" className="text-sm text-emerald-800">
        اكتملت الاستعادة المعزولة: {status.tablesCount} جدولًا و{status.documentsVerified} مرفقًا تم التحقق منه. لم تُبدَّل قاعدة البرنامج ولم يُفعّل الترقيم.
      </p> : null}
      {status.phase === "failed" ? <p role="alert" className="text-sm text-red-800">{status.reason}</p> : null}
      {error ? <p role="alert" className="text-sm text-red-800">{error}</p> : null}
    </section>
  );
}
