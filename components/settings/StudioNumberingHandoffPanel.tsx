"use client";

import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, CheckCircle2, Lock } from "lucide-react";

interface HandoffPreviewPayload {
  environmentLabel: string;
  environmentFingerprint: string;
  writer: {
    instanceId: string;
    state: "active" | "restored" | "transferred";
    archiveWriterMatchesSelf: boolean;
    hasSuccessor: boolean;
  };
  holdClassification: "active" | "studio_handoff_held" | "restore_target_held" | "transferred";
  holdReasonAr: string;
  lineage: string;
  hasStudio0095Receipt: boolean;
  hasMigration0104Receipt: boolean;
  databaseObserved: {
    noteAr: string;
    sequenceLastValue: string;
    sequenceIsCalled: boolean;
    committedPatientCount: number;
    committedMaxByPrefix: Record<string, string>;
    retiredMaxByPrefix: Record<string, string>;
    studioOwnerMirrorPolicy: { prefix: string; startNumber: string } | null;
  };
  externalStudioAuthority: {
    status: "present" | "missing_file" | "missing_lineage" | "invalid";
    authorityDirConfigured: boolean;
    entryStatus: "unsealed" | "sealed" | "absent" | "invalid";
    transferredTo: string | null;
    record: {
      lineage: string;
      generation: string;
      activePrefix: string;
      startNumbers: Record<string, string>;
      reservedThrough: Record<string, string>;
      updatedAt: string;
    } | null;
    witness: {
      lineage: string;
      generation: string;
      sha256: string;
    } | null;
    mirrorMatches: boolean | null;
  };
  readyToHandoff: boolean;
  blockerCode: string | null;
  blockerMessageAr: string | null;
  requiredEvidenceAr: string | null;
}

export function StudioNumberingHandoffPanel({ onReleased }: { onReleased?: () => void }) {
  const [data, setData] = useState<HandoffPreviewPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [reason, setReason] = useState("اعتماد تسليم ترقيم Studio بعد مطابقة أعلى رقم محجوز");
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const response = await fetch("/api/settings/patient-numbering/handoff", { cache: "no-store" });
      const payload = await response.json().catch(() => null);
      if (!response.ok) {
        throw new Error(payload?.message ?? "تعذّر تحميل معاينة حالة جهة الإصدار.");
      }
      setData(payload as HandoffPreviewPayload);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "تعذّر تحميل معاينة حالة جهة الإصدار.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function submitHandoff(event: React.FormEvent) {
    event.preventDefault();
    const witness = data?.externalStudioAuthority?.witness;
    if (busy || !data?.readyToHandoff || !witness || reason.trim().length < 3) return;
    setBusy(true);
    setError(null);
    setSuccess(null);
    try {
      const response = await fetch("/api/settings/patient-numbering/handoff", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          lineage: witness.lineage,
          generation: witness.generation,
          sha256: witness.sha256,
          expectedEnvironmentFingerprint: data.environmentFingerprint,
          reason: reason.trim(),
        }),
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok) {
        throw new Error(payload?.message ?? "تعذّر اعتماد تسليم الترقيم.");
      }
      setSuccess("تم ختم مصدر ترقيم Studio وتفعيل جهة إصدار الأرقام بنجاح فوق أعلى رقم مثبت.");
      await load();
      onReleased?.();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "تعذّر اعتماد تسليم الترقيم.");
    } finally {
      setBusy(false);
    }
  }

  if (loading && !data) {
    return (
      <section className="rounded-xl border border-slate-200 bg-white p-4 text-sm text-slate-600" data-testid="studio-handoff-panel">
        جارٍ فحص حالة جهة إصدار الأرقام…
      </section>
    );
  }

  if (!data) {
    return error ? (
      <section className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-800" data-testid="studio-handoff-panel">
        {error}
      </section>
    ) : null;
  }

  const isHeld = data.holdClassification !== "active";
  const record = data.externalStudioAuthority.record;
  const committedEntries = Object.entries(data.databaseObserved.committedMaxByPrefix);
  const retiredEntries = Object.entries(data.databaseObserved.retiredMaxByPrefix);

  return (
    <section
      data-testid="studio-handoff-panel"
      className={`space-y-4 rounded-xl border p-5 ${
        isHeld ? "border-amber-300 bg-amber-50/70" : "border-emerald-200 bg-emerald-50/50"
      }`}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-start gap-2.5">
          {isHeld ? (
            <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-amber-700" />
          ) : (
            <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-emerald-700" />
          )}
          <div>
            <h2 className="font-bold text-slate-900">
              {isHeld ? "وقف مؤقت لإصدار أرقام الملفات — معاينة تسليم Studio" : "جهة إصدار أرقام الملفات نشطة"}
            </h2>
            <p className="mt-1 text-sm leading-relaxed text-slate-700">{data.holdReasonAr}</p>
          </div>
        </div>
        <button
          type="button"
          onClick={() => void load()}
          disabled={busy || loading}
          className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
        >
          تحديث حالة الإصدار
        </button>
      </div>

      {error ? (
        <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs font-bold text-red-800">
          {error}
        </p>
      ) : null}
      {success ? (
        <p role="status" className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs font-bold text-emerald-800">
          {success}
        </p>
      ) : null}

      <div className="grid gap-3 text-xs sm:grid-cols-2">
        <div className="rounded-lg border border-slate-200 bg-white p-3 space-y-1">
          <div className="font-bold text-slate-600">الأرقام المرصودة داخل القاعدة</div>
          <div dir="ltr" className="font-mono text-slate-800">
            seq={data.databaseObserved.sequenceLastValue} ({data.databaseObserved.sequenceIsCalled ? "called" : "uncalled"}) · files={data.databaseObserved.committedPatientCount}
          </div>
          <div>
            أعلى رقم محفوظ في المرضى:{" "}
            <span dir="ltr" className="font-mono font-semibold">
              {committedEntries.length ? committedEntries.map(([k, v]) => `${k}:${v}`).join(", ") : "لا يوجد"}
            </span>
          </div>
          <div>
            أعلى رقم متقاعد:{" "}
            <span dir="ltr" className="font-mono font-semibold">
              {retiredEntries.length ? retiredEntries.map(([k, v]) => `${k}:${v}`).join(", ") : "لا يوجد"}
            </span>
          </div>
          <p className="text-[11px] text-slate-500">{data.databaseObserved.noteAr}</p>
        </div>

        <div className="rounded-lg border border-slate-200 bg-white p-3 space-y-1">
          <div className="font-bold text-slate-600">شاهد سلطة Studio الخارجي ({data.lineage})</div>
          {record ? (
            <>
              <div>
                البادئة النشطة: <span dir="ltr" className="font-mono font-bold">{record.activePrefix}</span>
              </div>
              <div>
                بدايات السلاسل:{" "}
                <span dir="ltr" className="font-mono font-semibold">
                  {Object.entries(record.startNumbers).map(([k, v]) => `${k}:${v}`).join(", ")}
                </span>
              </div>
              <div>
                أعلى رقم محجوز (شاملاً المتراجع عنه):{" "}
                <span dir="ltr" className="font-mono font-bold text-navy-900">
                  {Object.entries(record.reservedThrough).length
                    ? Object.entries(record.reservedThrough).map(([k, v]) => `${k}:${v}`).join(", ")
                    : "0"}
                </span>
              </div>
            </>
          ) : (
            <div className="text-amber-900 font-semibold">
              الحالة: <span dir="ltr" className="font-mono">{data.externalStudioAuthority.status}</span>
            </div>
          )}
        </div>
      </div>

      {data.blockerMessageAr ? (
        <div className="rounded-lg border border-amber-300 bg-white p-3 text-xs leading-relaxed text-amber-950 space-y-1.5" data-testid="studio-handoff-blocker">
          <div className="flex items-center gap-1.5 font-bold">
            <Lock className="h-4 w-4 text-amber-700" />
            <span>الحماية مفعّلة ({data.blockerCode})</span>
          </div>
          <p>{data.blockerMessageAr}</p>
          {data.requiredEvidenceAr ? <p className="font-semibold">{data.requiredEvidenceAr}</p> : null}
        </div>
      ) : null}

      {data.readyToHandoff && data.externalStudioAuthority.witness ? (
        <form onSubmit={submitHandoff} className="space-y-3 rounded-lg border border-emerald-300 bg-white p-4">
          <p className="text-xs font-bold text-slate-800">
            شاهد Studio الأصلي متحقق منه ومطابق لهذه القاعدة والبيئة ({data.environmentLabel}). الاعتماد يختم سجل Studio القديم ويفعّل الإصدار بدءًا مما بعد أعلى رقم محجوز ومتقاعد وصادر.
          </p>
          <label className="block text-xs font-semibold text-slate-700">
            سبب اعتماد التسليم
            <input
              type="text"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              minLength={3}
              maxLength={300}
              required
              disabled={busy}
              className="input mt-1 block w-full"
            />
          </label>
          <button
            type="submit"
            disabled={busy || reason.trim().length < 3}
            className="btn btn-primary min-h-11"
          >
            {busy ? "جارٍ ختم المصدر وتفعيل الإصدار…" : "اعتماد تسليم ترقيم Studio ورفع الوقف"}
          </button>
        </form>
      ) : null}
    </section>
  );
}
