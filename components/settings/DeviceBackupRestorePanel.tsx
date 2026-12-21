"use client";

import { deviceArchiveChunkEnd, splitDeviceArchive } from "@/lib/restore/device-archive-container";
import { useEffect, useRef, useState } from "react";

const endpoint = "/api/settings/backup/device-restore";
type Status = {
  available?: boolean;
  portable?: boolean;
  patients?: number;
  invoices?: number;
  eligible?: boolean;
  approved?: boolean;
  rollbackPending?: boolean;
  portableUpload?: boolean;
  bytes?: number;
  legacyBytes?: number;
  maxBytes?: number;
  acceptsSignedProof?: boolean;
  chunkBytes?: number;
  id?: string;
  phase?: "idle" | "uploading" | "restoring" | "complete" | "failed" | "active";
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

export function canSelectDeviceArchive(status: Status) {
  if (!status.available || status.approved) return false;
  return status.phase === "idle" || status.phase === "failed" ||
    (status.phase === "uploading" && status.received !== status.bytes);
}

export function DeviceBackupRestorePanel() {
  const [status, setStatus] = useState<Status | null>(null);
  const [password, setPassword] = useState("");
  const [notice, setNotice] = useState("جارٍ التحقق من صلاحية الاستعادة…");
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
        if ([401, 403].includes(response.status)) { if (live) {
          setStatus(null);
          setNotice(response.status === 401 ? "سجّل الدخول بحساب المالك لرفع نسخة من الجهاز." : "استعادة الملفات متاحة لحساب المالك الموثّق فقط.");
        } return; }
        const next = await getStatus(response);
        if (live) setStatus(next);
      } catch { if (live) setNotice("تعذّر تحميل خدمة الاستعادة. حدّث الصفحة للمحاولة مجددًا."); }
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
      if (!proof && !status.portable && archive.size !== status.legacyBytes) {
        throw new Error("اختر ملفًا موقّعًا من مصدر النسخة، أو نسخة قديمة معتمدة مسبقًا.");
      }
      const fileDigest = !proof && status.portable
        ? Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", await archive.arrayBuffer())))
          .map(byte => byte.toString(16).padStart(2, "0")).join("") : undefined;
      const started = await requestAction("start", { bytes: archive.size, ...(proof ? { proof } : { fileDigest }) });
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

  async function selectDatabase(action: "activate" | "revert") {
    if (!status?.id || busy || !confirmed || !password) return;
    setBusy(true); setError(""); setPassword(""); setConfirmed(false);
    try {
      await requestAction(action, { id: status.id, confirm: action === "activate" ? "activate-verified" : "restore-original", password });
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "تعذّر تأكيد القرار. تحقّق من الحالة قبل المحاولة مجددًا.");
    } finally { setBusy(false); }
  }

  if (!status) return <section id="device-restore" className="mb-4 rounded-2xl border bg-white p-4">
    <h2 className="font-black">استعادة من جهازك</h2><p role="status" className="mt-2 text-sm">{notice}</p>
  </section>;
  const active = status.phase === "active";
  const reverting = active || Boolean(status.approved);
  const completeUpload = status.phase === "uploading" && status.received === status.bytes;
  return (
    <section id="device-restore" className="mb-4 scroll-mt-28 space-y-3 rounded-2xl border border-slate-200 bg-white p-4">
      <h2 className="text-sm font-black text-navy-950">استعادة من ملف جهازك</h2>
      <p className="text-sm text-slate-700">للمالك فقط. تُفحص النسخة في قاعدة ومجلد منفصلين. تشغيلها يتطلب تأكيدًا آخر ولا ينقل حق إصدار أرقام الملفات.</p>
      {!status.available ? <p className="text-sm text-amber-800">تعذّر فتح وجهة الاستعادة المعزولة. راجع إعداد الوجهة ومساحة التخزين ثم حدّث الصفحة.</p> : null}
      {canSelectDeviceArchive(status) ? <>
        <label className="block space-y-1 text-sm">
          <span>النسخة الموحّدة (البيانات والأشعّة)</span>
          {status.portable ? <span className="block text-slate-600">
            اختر أي نسخة كاملة من ميني أو كلاسك بصيغة tar.gz حتى 192 ميجابايت. تُحسب البصمة تلقائيًا. ملف SQL وحده لا يضم المرفقات.
          </span> : status.acceptsSignedProof ? <span className="block text-slate-600">
            اختر ملف aqlanrestore الموقّع من مصدر موثوق، دون تقييد بتاريخ النسخة. تقبل ملفات tar.gz القديمة المعتمدة مسبقًا فقط.
          </span> : null}
          <input ref={input} className="block w-full min-w-0 text-sm file:me-3 file:rounded-xl file:border-0 file:bg-navy-950 file:px-4 file:py-2.5 file:font-bold file:text-white" aria-label="اختيار نسخة احتياطية من جهازي" type="file" accept={status.acceptsSignedProof ? ".aqlanrestore,.tar.gz" : ".tar.gz"} disabled={busy}
            onChange={(e) => { setFile(e.target.files?.[0] ?? null); setConfirmed(false); setError(""); }} />
        </label>
        {file && !busy && <div className="flex flex-wrap items-center gap-2 text-sm">
          <span role="status" className="break-all">الملف المختار <bdi>{file.name}</bdi></span>
          <button type="button" className="rounded-lg border px-3 py-1" onClick={() => {
            setFile(null); setConfirmed(false); setError("");
            if (input.current) input.current.value = "";
          }}>مسح الاختيار</button>
        </div>}
        <label className="flex gap-2 text-sm"><input type="checkbox" disabled={busy} checked={confirmed}
          onChange={(e) => setConfirmed(e.target.checked)} /> أوافق على رفع الملف المختار إلى وجهة الاستعادة المعزولة.</label>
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
      {status.phase === "complete" || active ? <div className="space-y-3 rounded-xl bg-slate-50 p-3 text-sm">
        {typeof status.patients === "number" && <p>المرضى {status.patients} · الفواتير {status.invoices} · المرفقات {status.documentsVerified}</p>}
        {active && <p className="font-black">تعمل شاشات كلاسك على النسخة المستعادة.</p>}
        {status.approved && <p role="status">سُجّل قرار التفعيل. يلزم إيقاف العمل وإعادة تشغيل خدمة كلاسك في نافذة الصيانة لتطبيقه.</p>}
        {status.rollbackPending ? <p role="status">سُجّل الرجوع. أعد تشغيل الخدمة للعودة إلى القاعدة والمرفقات السابقة.</p> :
        active || status.eligible ? <>
          <p>{active ? "بعد إعادة التشغيل ستعود إلى بيانات ما قبل التفعيل. التعديلات على النسخة المستعادة تبقى منفصلة ولن تندمج تلقائيًا." :
            status.approved ? "يمكنك سحب الموافقة قبل إعادة التشغيل." :
            "بعد التأكيد وإعادة تشغيل الخدمة ستفتح الشاشات على النسخة المستعادة بحساب مالك كلاسك. تبقى حسابات النسخة معطّلة والترقيم محجوزًا، وتبقى قاعدة كلاسك السابقة ومرفقاتها للرجوع."}</p>
          <label className="block font-bold">كلمة مرور مالك كلاسك
            <input type="password" autoComplete="current-password" className="mt-1 block w-full max-w-sm rounded-lg border p-2"
              disabled={busy} value={password} onChange={e => setPassword(e.target.value)} />
          </label>
          <label className="flex items-center gap-2"><input type="checkbox" disabled={busy}
            checked={confirmed} onChange={e => setConfirmed(e.target.checked)} />
            {active ? "أؤكد العودة إلى قاعدة كلاسك السابقة." : status.approved ? "أؤكد إلغاء التفعيل المعلّق." : "راجعت الأعداد وأؤكد اعتماد هذه النسخة للعمل بعد إعادة التشغيل."}
          </label>
          <button type="button" disabled={busy || !confirmed || !password} onClick={() => void selectDatabase(reverting ? "revert" : "activate")}
            className="rounded-xl bg-navy-950 px-4 py-2.5 font-black text-white disabled:opacity-50">
            {active ? "الرجوع إلى بياناتي السابقة" : status.approved ? "إلغاء قرار التفعيل" : "اعتماد النسخة للعمل في كلاسك"}
          </button>
        </> : <p>هذه الاستعادة معزولة فقط. يتطلب التفعيل توافق هوية النسخة وتهيئة وجهة كلاسك التجريبية.</p>}
      </div> : null}
      {status.phase === "failed" && <p className="text-sm text-amber-800">تعذّرت المحاولة السابقة. {status.reason}</p>}
      {status.phase === "failed" && status.portable && <p className="text-sm text-slate-600">يمكنك اختيار الملف الآن. يبقى الرفع مشروطًا بجاهزية الوجهة المعزولة، ولن تتغير قاعدة العمل.</p>}
      {status.phase === "complete" && !status.approved && <p className="text-sm text-slate-600">لاستعادة ملف آخر يلزم تجهيز قاعدة معزولة جديدة وفارغة ثم تحديث الصفحة. تبقى البيانات السابقة محفوظة.</p>}
      {error ? <p role="alert" className="text-sm text-red-800">{error}</p> : null}
    </section>
  );
}
